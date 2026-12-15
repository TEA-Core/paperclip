import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  databaseStatementCount,
  heartbeatRunEvents,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  type Db,
} from "@paperclipai/db";
import { ISSUE_STATUSES, requestConfirmationPayloadSchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  agentInstructionsChangeTargetKey,
  changeConsentGateService,
  redeemConsumedChangeConsent,
  skillChangeTargetKey,
} from "../services/change-consent-gate.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("changeConsentGateService", () => {
  type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reflection-coach-gate-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedGateFixture() {
    const companyId = randomUUID();
    const coachId = randomUUID();
    const sourceRunId = randomUUID();
    const proposalIssueId = randomUUID();
    const skillId = randomUUID();
    const targetKey = skillChangeTargetKey(skillId);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      defaultResponsibleUserId: "board-user",
    });
    await db.insert(agents).values({
      id: coachId,
      companyId,
      name: "Reflection Coach",
      role: "general",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { canCreateSkills: true },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId,
      agentId: coachId,
      status: "succeeded",
    });
    await db.insert(issues).values({
      id: proposalIssueId,
      companyId,
      title: "Review Reflection Coach proposal",
      status: "in_review",
      priority: "medium",
      identifier: "PAP-1",
      issueNumber: 1,
      createdByAgentId: coachId,
    });

    return { companyId, coachId, sourceRunId, proposalIssueId, skillId, targetKey };
  }

  async function seedCarrierIssue(companyId: string, status: string) {
    const carrierIssueId = randomUUID();
    await db.insert(issues).values({
      id: carrierIssueId,
      companyId,
      title: "Adoption carrier",
      status,
      priority: "medium",
      identifier: `PAP-${Math.floor(Math.random() * 1_000_000) + 2}`,
      issueNumber: Math.floor(Math.random() * 1_000_000) + 2,
    });
    return carrierIssueId;
  }

  async function seedOtherCompany() {
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other Company",
      issuePrefix: "OTH",
      defaultResponsibleUserId: "board-user",
    });
    return otherCompanyId;
  }

  async function seedInstructionInteraction(input: {
    companyId: string;
    coachId: string;
    sourceRunId: string;
    proposalIssueId: string;
    carrierIssueId: string;
  }) {
    const targetKey = agentInstructionsChangeTargetKey(randomUUID());
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: input.companyId,
      issueId: input.proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId: input.sourceRunId,
      createdByAgentId: input.coachId,
      payload: {
        version: 1,
        prompt: "Apply this instruction diff?",
        detailsMarkdown: "```diff\n+Name the carrier.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
        adoptionCarrier: { issueId: input.carrierIssueId },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    return { interactionId, targetKey };
  }

  async function expectConsentUnconsumed(interactionId: string) {
    const [stored] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(stored?.result).toEqual({ version: 1, outcome: "accepted" });
  }

  it("rejects Reflection Coach skill mutation without an accepted bound interaction", async () => {
    const { companyId, coachId, targetKey } = await seedGateFixture();

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("rejects accepted interactions from the same run as the apply mutation", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: sourceRunId,
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("allows a previous-run accepted interaction with a displayed diff for the bound target", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    const actorRunId = randomUUID();

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId,
      targetKeys: [targetKey],
    })).resolves.toEqual({ interactionId });

    const [stored] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));

    expect(stored?.result).toMatchObject({
      consumedByRunId: actorRunId,
      outcome: "accepted",
      version: 1,
    });
    expect((stored?.result as { consumedAt?: unknown } | undefined)?.consumedAt).toEqual(expect.any(String));
  });

  it("rejects reusing an accepted interaction after it is consumed by a mutation", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).resolves.toMatchObject({ interactionId: expect.any(String) });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("allows legacy Reflection Coach target keys for durable accepted interactions", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, skillId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: `reflection-coach:company-skill:${skillId}`, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).resolves.toMatchObject({ interactionId: expect.any(String) });
  });

  it("rejects an instruction-bundle apply when the accepted confirmation names no adoption carrier", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const targetKey = agentInstructionsChangeTargetKey(randomUUID());
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this instruction diff?",
        detailsMarkdown: "```diff\n+Name the carrier.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });

    const [stored] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(stored?.result).toEqual({ version: 1, outcome: "accepted" });
  });

  it("rejects an instruction-bundle apply when the named carrier issue id is not a guid", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const targetKey = agentInstructionsChangeTargetKey(randomUUID());
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this instruction diff?",
        detailsMarkdown: "```diff\n+Name the carrier.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
        adoptionCarrier: { issueId: "SUP-22752" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
  });

  it("rejects a legacy instruction confirmation that does not name an adoption carrier", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const agentId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this instruction diff?",
        detailsMarkdown: "```diff\n+Name the carrier.\n```",
        target: { type: "custom", key: `reflection-coach:agent-instructions:${agentId}`, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [agentInstructionsChangeTargetKey(agentId)],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
  });

  it("allows an instruction-bundle apply when the accepted confirmation names a carrier issue id", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const targetKey = agentInstructionsChangeTargetKey(randomUUID());
    const interactionId = randomUUID();
    const carrierIssueId = await seedCarrierIssue(companyId, "in_review");
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this instruction diff?",
        detailsMarkdown: "```diff\n+Name the carrier.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
        adoptionCarrier: { issueId: carrierIssueId },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    const actorRunId = randomUUID();

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId,
      targetKeys: [targetKey],
    })).resolves.toMatchObject({ interactionId: expect.any(String) });

    const [stored] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(stored?.result).toMatchObject({
      consumedByRunId: actorRunId,
      outcome: "accepted",
      version: 1,
    });
  });

  it("rejects an instruction-bundle apply when the carrier issue does not exist and leaves the consent unconsumed", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const { interactionId, targetKey } = await seedInstructionInteraction({
      companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId: randomUUID(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
    await expectConsentUnconsumed(interactionId);
  });

  it("rejects an instruction-bundle apply when the carrier issue belongs to another company and leaves the consent unconsumed", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const otherCompanyId = await seedOtherCompany();
    const carrierIssueId = await seedCarrierIssue(otherCompanyId, "in_review");
    const { interactionId, targetKey } = await seedInstructionInteraction({
      companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
    await expectConsentUnconsumed(interactionId);
  });

  it("rejects an instruction-bundle apply when the carrier issue is cancelled and leaves the consent unconsumed", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const carrierIssueId = await seedCarrierIssue(companyId, "cancelled");
    const { interactionId, targetKey } = await seedInstructionInteraction({
      companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
    await expectConsentUnconsumed(interactionId);
  });

  it.each([
    {
      label: "cancels the carrier",
      apply: async (tx: DbTransaction, carrierIssueId: string) => {
        await tx.update(issues).set({ status: "cancelled" }).where(eq(issues.id, carrierIssueId));
      },
    },
    {
      label: "moves the carrier to another company",
      apply: async (tx: DbTransaction, carrierIssueId: string, otherCompanyId: string) => {
        await tx.update(issues).set({ companyId: otherCompanyId }).where(eq(issues.id, carrierIssueId));
      },
    },
    {
      label: "deletes the carrier",
      apply: async (tx: DbTransaction, carrierIssueId: string) => {
        await tx.delete(issues).where(eq(issues.id, carrierIssueId));
      },
    },
  ])(
    "refuses when another connection $label while the gate is applying, and leaves the consent unconsumed",
    async ({ apply }) => {
      const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
      const otherCompanyId = await seedOtherCompany();
      const carrierIssueId = await seedCarrierIssue(companyId, "in_review");
      const { interactionId, targetKey } = await seedInstructionInteraction({
        companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
      });
      const otherDb = createDb(tempDb!.connectionString);
      try {
        let markUpdated!: () => void;
        let releaseOther!: () => void;
        const updated = new Promise<void>((resolve) => { markUpdated = resolve; });
        const release = new Promise<void>((resolve) => { releaseOther = resolve; });
        const otherTx = otherDb.transaction(async (tx) => {
          await apply(tx, carrierIssueId, otherCompanyId);
          markUpdated();
          await release;
        });
        await updated;

        let gateSettled = false;
        const gate = changeConsentGateService(db).assertConsented({
          companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
        }).then(
          (value) => { gateSettled = true; return value; },
          (error) => { gateSettled = true; throw error; },
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(gateSettled).toBe(false);

        releaseOther();
        await expect(gate).rejects.toMatchObject({
          status: 403,
          details: { code: "reflection_coach_adoption_carrier_required" },
        });
        await otherTx;
        await expectConsentUnconsumed(interactionId);
      } finally {
        await otherDb.$client.end({ timeout: 1 });
      }
    },
  );

  it.each([
    {
      label: "cancels the carrier",
      apply: async (moverDb: Db, carrierIssueId: string) => {
        await moverDb.update(issues).set({ status: "cancelled" }).where(eq(issues.id, carrierIssueId));
      },
    },
    {
      label: "moves the carrier to another company",
      apply: async (moverDb: Db, carrierIssueId: string, otherCompanyId: string) => {
        await moverDb.update(issues).set({ companyId: otherCompanyId }).where(eq(issues.id, carrierIssueId));
      },
    },
    {
      label: "deletes the carrier",
      apply: async (moverDb: Db, carrierIssueId: string) => {
        await moverDb.delete(issues).where(eq(issues.id, carrierIssueId));
      },
    },
  ])(
    "holds the carrier row lock while consuming, so another connection that $label waits until the consent is spent",
    async ({ apply }) => {
      const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
      const otherCompanyId = await seedOtherCompany();
      const carrierIssueId = await seedCarrierIssue(companyId, "in_review");
      const { interactionId, targetKey } = await seedInstructionInteraction({
        companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
      });
      const actorRunId = randomUUID();
      const holderDb = createDb(tempDb!.connectionString);
      const moverDb = createDb(tempDb!.connectionString);
      try {
        // The holder locks the interaction row, so the gate blocks at its
        // consume update after it has taken the carrier row lock.
        let markHeld!: () => void;
        let releaseHolder!: () => void;
        const held = new Promise<void>((resolve) => { markHeld = resolve; });
        const release = new Promise<void>((resolve) => { releaseHolder = resolve; });
        const holderTx = holderDb.transaction(async (tx) => {
          await tx
            .select({ id: issueThreadInteractions.id })
            .from(issueThreadInteractions)
            .where(eq(issueThreadInteractions.id, interactionId))
            .for("update");
          markHeld();
          await release;
        });
        holderTx.catch(() => {});
        await held;

        let gateSettled = false;
        const gate = changeConsentGateService(db).assertConsented({
          companyId, actorAgentId: coachId, actorRunId, targetKeys: [targetKey],
        }).then(
          (value) => { gateSettled = true; return value; },
          (error) => { gateSettled = true; throw error; },
        );
        gate.catch(() => {});

        // Wait until the gate actually holds the carrier row lock.
        let carrierLocked = false;
        for (let attempt = 0; attempt < 100 && !carrierLocked; attempt += 1) {
          const rows = await db.execute(
            sql`SELECT 1 FROM pg_locks WHERE relation = 'issues'::regclass AND mode = 'RowShareLock' AND granted LIMIT 1`,
          );
          carrierLocked = rows.length > 0;
          if (!carrierLocked) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(carrierLocked).toBe(true);
        expect(gateSettled).toBe(false);

        let moverSettled = false;
        const mover = apply(moverDb, carrierIssueId, otherCompanyId).then(
          () => { moverSettled = true; },
          () => { moverSettled = true; },
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(moverSettled).toBe(false);
        expect(gateSettled).toBe(false);

        releaseHolder();
        await expect(gate).resolves.toMatchObject({ interactionId });
        await holderTx;
        await mover;
        expect(moverSettled).toBe(true);

        const [stored] = await db
          .select({ result: issueThreadInteractions.result })
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, interactionId));
        expect(stored?.result).toMatchObject({ consumedByRunId: actorRunId, outcome: "accepted" });
      } finally {
        await holderDb.$client.end({ timeout: 1 });
        await moverDb.$client.end({ timeout: 1 });
      }
    },
  );

  it("pins the success path to exactly three database statements", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const carrierIssueId = await seedCarrierIssue(companyId, "in_review");
    const { targetKey } = await seedInstructionInteraction({
      companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
    });

    const before = databaseStatementCount();
    await expect(changeConsentGateService(db).assertConsented({
      companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
    })).resolves.toMatchObject({ interactionId: expect.any(String) });
    expect(databaseStatementCount() - before).toBe(3);
  });

  it("pins the carrier refusal path to exactly two database statements and no update", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
    const carrierIssueId = await seedCarrierIssue(companyId, "cancelled");
    const { interactionId, targetKey } = await seedInstructionInteraction({
      companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
    });

    const before = databaseStatementCount();
    await expect(changeConsentGateService(db).assertConsented({
      companyId, actorAgentId: coachId, actorRunId: randomUUID(), targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_adoption_carrier_required" },
    });
    expect(databaseStatementCount() - before).toBe(2);
    await expectConsentUnconsumed(interactionId);
  });

  it("pins the carrier lookup to the issues_company_id_uq index", async () => {
    const { companyId } = await seedGateFixture();
    const carrierIssueId = await seedCarrierIssue(companyId, "in_review");
    await db.execute(sql`INSERT INTO issues (company_id, title, status) SELECT ${companyId}, 'plan filler', 'in_review' FROM generate_series(1, 1000)`);
    await db.execute(sql`ANALYZE issues`);

    const rows = await db.execute(
      sql`EXPLAIN (FORMAT JSON) SELECT status FROM issues WHERE id = ${carrierIssueId} AND company_id = ${companyId} LIMIT 1 FOR SHARE`,
    );
    const plan = JSON.stringify(rows);
    expect(plan).toContain("Index Scan");
    expect(plan).toContain("issues_company_id_uq");
  });

  it.each(ISSUE_STATUSES.filter((status) => status !== "cancelled"))(
    "allows an instruction-bundle apply when the carrier issue status is %s",
    async (status) => {
      const { companyId, coachId, sourceRunId, proposalIssueId } = await seedGateFixture();
      const carrierIssueId = await seedCarrierIssue(companyId, status);
      const { interactionId, targetKey } = await seedInstructionInteraction({
        companyId, coachId, sourceRunId, proposalIssueId, carrierIssueId,
      });
      const actorRunId = randomUUID();

      await expect(changeConsentGateService(db).assertConsented({
        companyId, actorAgentId: coachId, actorRunId, targetKeys: [targetKey],
      })).resolves.toMatchObject({ interactionId });

      const [stored] = await db
        .select({ result: issueThreadInteractions.result })
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId));
      expect(stored?.result).toMatchObject({ consumedByRunId: actorRunId, outcome: "accepted" });
    },
  );

  // A consumed-consent receipt stands in for a second consumption only for the
  // company, actor and run that consumed it. Each case changes one binding.
  it.each([
    ["another actor", { actorAgentId: randomUUID() }],
    ["another run", { actorRunId: randomUUID() }],
    ["another company", { companyId: randomUUID() }],
  ])("refuses to redeem a consumed-consent receipt for %s", async (_label, change) => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    const actorRunId = randomUUID();
    const consent = await changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId,
      targetKeys: [targetKey],
    });
    expect(consent).not.toBeNull();

    expect(redeemConsumedChangeConsent(consent!, {
      companyId,
      actorAgentId: coachId,
      actorRunId,
      targetKey,
      ...change,
    })).toBe(false);
  });
});

describe("instruction confirmation payload", () => {
  it("keeps a named adoption carrier through the confirmation schema", () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const parsed = requestConfirmationPayloadSchema.parse({
      version: 1,
      prompt: "Apply this instruction diff?",
      adoptionCarrier: { issueId },
    });
    expect(parsed.adoptionCarrier).toEqual({ issueId });
  });

  it("rejects an adoption carrier that does not name an issue id", () => {
    expect(requestConfirmationPayloadSchema.safeParse({
      version: 1,
      prompt: "Apply this instruction diff?",
      adoptionCarrier: { issueId: "SUP-22752" },
    }).success).toBe(false);
  });
});
