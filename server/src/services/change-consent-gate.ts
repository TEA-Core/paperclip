import type { Db } from "@paperclipai/db";
import { issues, issueThreadInteractions } from "@paperclipai/db";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  requestConfirmationAdoptionCarrierSchema,
  type RequestConfirmationPayload,
  type RequestConfirmationResult,
} from "@paperclipai/shared";
import { forbidden } from "../errors.js";

export const AGENT_PROFILE_CHANGE_CONSENT_FIELDS = ["name", "role", "title", "capabilities"] as const;

type ConsumedRequestConfirmationResult = RequestConfirmationResult & {
  consumedAt?: string | null;
  consumedByRunId?: string | null;
};

/**
 * Proof that this process consumed one accepted request_confirmation. Only
 * `assertConsented` issues one; a copy, a JSON round trip or a reused receipt
 * does not redeem. A caller hands it to a later authorization door in the same
 * request so that door does not consume a second confirmation.
 */
export type ConsumedChangeConsent = Readonly<{ interactionId: string }>;

type ConsumedChangeConsentBinding = {
  companyId: string;
  actorAgentId: string;
  actorRunId: string;
  targetKeys: string[];
};

const issuedChangeConsents = new WeakMap<ConsumedChangeConsent, ConsumedChangeConsentBinding>();

/** Single use: true only for an issued, unredeemed receipt bound to this company, actor, run and target key. */
export function redeemConsumedChangeConsent(
  consent: ConsumedChangeConsent,
  expected: { companyId: string; actorAgentId: string | null | undefined; actorRunId: string | null | undefined; targetKey: string },
): boolean {
  const binding = issuedChangeConsents.get(consent);
  if (!binding) return false;
  issuedChangeConsents.delete(consent);
  return binding.companyId === expected.companyId
    && binding.actorAgentId === expected.actorAgentId
    && binding.actorRunId === expected.actorRunId
    && binding.targetKeys.includes(expected.targetKey);
}

export function agentInstructionsChangeTargetKey(agentId: string) {
  return `agent:${agentId}:instructions`;
}

// SUP-23042: exact-match predicate for the instruction-bundle consent target,
// shared by the reflection-coach creation-time delivery classification.
export function isAgentInstructionsChangeTargetKey(targetKey: string) {
  return (
    targetKey.startsWith("agent:") &&
    targetKey.endsWith(":instructions") &&
    targetKey.slice("agent:".length, -":instructions".length).length > 0
  );
}

export function agentProfileChangeTargetKey(agentId: string) {
  return `agent:${agentId}:profile`;
}

/** Canonical and legacy consent targets that deliver a peer configuration proposal. */
export function agentConfigurationChangeTargetId(key: string): string | null {
  return /^agent:([^:]+):(?:instructions|profile)$/.exec(key)?.[1]
    ?? /^reflection-coach:agent-(?:instructions|description):([^:]+)$/.exec(key)?.[1]
    ?? null;
}

export function skillChangeTargetKey(skillId: string) {
  return `skill:${skillId}`;
}

export function skillSlugChangeTargetKey(slug: string) {
  return `skill-slug:${slug}`;
}

export function skillImportChangeTargetKey(source: string) {
  return `skill-import:${source}`;
}

export function skillsScanProjectsChangeTargetKey() {
  return "skills:scan-projects";
}

export function touchesAgentProfileChangeConsentFields(patchData: Record<string, unknown>) {
  return AGENT_PROFILE_CHANGE_CONSENT_FIELDS.some((key) =>
    Object.prototype.hasOwnProperty.call(patchData, key),
  );
}

function readNonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function payloadHasDisplayedDiff(payload: RequestConfirmationPayload) {
  const details = readNonEmptyString(payload.detailsMarkdown);
  if (!details) return false;
  if (/```diff\b/i.test(details)) return true;
  return /(^|\n)[+-][^\n]+/.test(details);
}

export const REFLECTION_COACH_ADOPTION_CARRIER_REQUIRED =
  "reflection_coach_adoption_carrier_required";

function isInstructionConsentTargetKey(targetKey: string) {
  if (isAgentInstructionsChangeTargetKey(targetKey)) return true;
  const legacyPrefix = "reflection-coach:agent-instructions:";
  return targetKey.startsWith(legacyPrefix) && targetKey.length > legacyPrefix.length;
}

function adoptionCarrierIssueId(payload: RequestConfirmationPayload) {
  const parsed = requestConfirmationAdoptionCarrierSchema.safeParse(payload.adoptionCarrier);
  return parsed.success ? parsed.data.issueId : null;
}

function requestConfirmationResultConsumed(result: RequestConfirmationResult | null) {
  const consumed = result as ConsumedRequestConfirmationResult | null;
  return Boolean(readNonEmptyString(consumed?.consumedByRunId) || readNonEmptyString(consumed?.consumedAt));
}

function markRequestConfirmationResultConsumed(
  result: RequestConfirmationResult,
  actorRunId: string,
  consumedAt: Date,
): ConsumedRequestConfirmationResult {
  return {
    ...result,
    consumedAt: consumedAt.toISOString(),
    consumedByRunId: actorRunId,
  };
}

function legacyTargetKeysFor(targetKey: string) {
  if (targetKey.startsWith("agent:") && targetKey.endsWith(":instructions")) {
    const agentId = targetKey.slice("agent:".length, -":instructions".length);
    if (agentId) return [`reflection-coach:agent-instructions:${agentId}`];
  }
  if (targetKey.startsWith("agent:") && targetKey.endsWith(":profile")) {
    const agentId = targetKey.slice("agent:".length, -":profile".length);
    if (agentId) return [`reflection-coach:agent-description:${agentId}`];
  }
  if (targetKey.startsWith("skill:")) {
    const skillId = targetKey.slice("skill:".length);
    if (skillId) return [`reflection-coach:company-skill:${skillId}`];
  }
  if (targetKey.startsWith("skill-slug:")) {
    const slug = targetKey.slice("skill-slug:".length);
    if (slug) return [`reflection-coach:company-skill-slug:${slug}`];
  }
  if (targetKey.startsWith("skill-import:")) {
    const source = targetKey.slice("skill-import:".length);
    if (source) {
      return [
        `reflection-coach:company-skill-import:${source}`,
        `reflection-coach:company-skill-catalog:${source}`,
      ];
    }
  }
  if (targetKey === "skills:scan-projects") {
    return ["reflection-coach:company-skills:scan-projects"];
  }
  return [];
}

function expandTargetKeysForLegacyCompatibility(targetKeys: string[]) {
  const expanded = new Set<string>();
  for (const targetKey of targetKeys) {
    expanded.add(targetKey);
    for (const legacyTargetKey of legacyTargetKeysFor(targetKey)) {
      expanded.add(legacyTargetKey);
    }
  }
  return [...expanded];
}

export function changeConsentGateService(db: Db | Parameters<Parameters<Db["transaction"]>[0]>[0]) {
  return {
    assertConsented: async (input: {
      companyId: string;
      actorAgentId: string | null | undefined;
      actorRunId: string | null | undefined;
      targetKeys: string[];
    }): Promise<ConsumedChangeConsent | null> => {
      const actorAgentId = readNonEmptyString(input.actorAgentId);
      if (!actorAgentId) return null;

      const actorRunId = readNonEmptyString(input.actorRunId);
      if (!actorRunId) {
        throw forbidden("Reflection Coach mutations require a run id", {
          code: "reflection_coach_mutation_run_id_required",
        });
      }

      const targetKeys = [...new Set(input.targetKeys.map(readNonEmptyString).filter((key): key is string => Boolean(key)))];
      if (targetKeys.length === 0) {
        throw forbidden("Reflection Coach mutation target is not gateable", {
          code: "reflection_coach_mutation_target_required",
        });
      }
      const queryTargetKeys = expandTargetKeysForLegacyCompatibility(targetKeys);

      const targetKeyPredicate = or(
        ...queryTargetKeys.map((targetKey) =>
          sql`${issueThreadInteractions.payload}->'target'->>'key' = ${targetKey}`,
        ),
      );

      const rows = await db
        .select({
          id: issueThreadInteractions.id,
          sourceRunId: issueThreadInteractions.sourceRunId,
          payload: issueThreadInteractions.payload,
          result: issueThreadInteractions.result,
        })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, input.companyId),
          eq(issueThreadInteractions.createdByAgentId, actorAgentId),
          eq(issueThreadInteractions.kind, "request_confirmation"),
          eq(issueThreadInteractions.status, "accepted"),
          targetKeyPredicate,
        ))
        .orderBy(desc(issueThreadInteractions.resolvedAt), desc(issueThreadInteractions.createdAt))
        .limit(10);

      const accepted = rows.find((row) => {
        const payload = row.payload as RequestConfirmationPayload;
        const result = row.result as RequestConfirmationResult | null;
        return payload.target?.type === "custom"
          && queryTargetKeys.includes(payload.target.key)
          && result?.outcome === "accepted"
          && !requestConfirmationResultConsumed(result)
          && payloadHasDisplayedDiff(payload)
          && Boolean(row.sourceRunId)
          && row.sourceRunId !== actorRunId;
      });

      if (!accepted) {
        throw forbidden(
          "Reflection Coach mutations require an accepted request_confirmation with a displayed diff for this target, "
            + "created in a previous run and not already consumed.",
          {
            code: "reflection_coach_mutation_gate_required",
            targetKeys,
          },
        );
      }

      const acceptedResult = accepted.result as RequestConfirmationResult | null;
      if (!acceptedResult) {
        throw forbidden(
          "Reflection Coach mutations require an accepted request_confirmation with a displayed diff for this target, "
            + "created in a previous run and not already consumed.",
          {
            code: "reflection_coach_mutation_gate_required",
            targetKeys,
          },
        );
      }

      const acceptedPayload = accepted.payload as RequestConfirmationPayload;
      const acceptedTargetKey = acceptedPayload.target?.type === "custom" ? acceptedPayload.target.key : null;
      let carrierIssueId: string | null = null;
      if (acceptedTargetKey && isInstructionConsentTargetKey(acceptedTargetKey)) {
        carrierIssueId = adoptionCarrierIssueId(acceptedPayload);
        if (!carrierIssueId) {
          throw forbidden(
            "Reflection Coach instruction-bundle mutations require the accepted confirmation to name an adoption carrier issue in payload.adoptionCarrier.issueId.",
            {
              code: REFLECTION_COACH_ADOPTION_CARRIER_REQUIRED,
              targetKeys,
            },
          );
        }
      }

      // The carrier validation and the consent consume are one atomic step:
      // the carrier row is locked FOR SHARE inside a transaction and
      // re-read there, so a concurrent cancel, company move, or delete on
      // another connection cannot land between the check and the consume.
      const consume = async (conn: typeof db) => {
        if (carrierIssueId) {
          const [carrier] = await conn
            .select({ status: issues.status })
            .from(issues)
            .where(and(eq(issues.id, carrierIssueId), eq(issues.companyId, input.companyId)))
            .limit(1)
            .for("share");

          if (!carrier || carrier.status === "cancelled") {
            throw forbidden(
              "Reflection Coach instruction-bundle mutations require the adoption carrier issue to exist in the same company and not be cancelled.",
              {
                code: REFLECTION_COACH_ADOPTION_CARRIER_REQUIRED,
                targetKeys,
              },
            );
          }
        }

        const now = new Date();
        const [consumedRow] = await conn
          .update(issueThreadInteractions)
          .set({
            result: markRequestConfirmationResultConsumed(acceptedResult, actorRunId, now),
            updatedAt: now,
          })
          .where(and(
            eq(issueThreadInteractions.id, accepted.id),
            eq(issueThreadInteractions.companyId, input.companyId),
            eq(issueThreadInteractions.createdByAgentId, actorAgentId),
            eq(issueThreadInteractions.kind, "request_confirmation"),
            eq(issueThreadInteractions.status, "accepted"),
            sql`${issueThreadInteractions.result}->>'outcome' = 'accepted'`,
            sql`coalesce(${issueThreadInteractions.result}->>'consumedByRunId', ${issueThreadInteractions.result}->>'consumedAt') is null`,
          ))
          .returning({ id: issueThreadInteractions.id });
        return consumedRow;
      };

      const transactionalDb = db as Db;
      const consumed = typeof transactionalDb.transaction === "function"
        ? await transactionalDb.transaction(async (tx) => consume(tx as typeof db))
        : await consume(db);

      if (!consumed) {
        throw forbidden(
          "Reflection Coach mutations require an accepted request_confirmation with a displayed diff for this target, "
            + "created in a previous run and not already consumed.",
          {
            code: "reflection_coach_mutation_gate_required",
            targetKeys,
          },
        );
      }

      const receipt: ConsumedChangeConsent = Object.freeze({ interactionId: consumed.id });
      issuedChangeConsents.set(receipt, { companyId: input.companyId, actorAgentId, actorRunId, targetKeys });
      return receipt;
    },
  };
}
