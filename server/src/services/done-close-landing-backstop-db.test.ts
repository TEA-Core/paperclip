import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, issues, type Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { buildDiscoveryQuery, selectLandingCandidates } from "./done-close-landing-backstop.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping blocked draft discovery test: ${support.reason ?? "embedded Postgres unavailable"}`);
}

describeEmbeddedPostgres("blocked draft discovery against Postgres", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-draft-retry-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("rediscovers this sweep's blocked draft park after the done lookback, but not other parks", async () => {
    const companyId = randomUUID();
    const ownId = randomUUID();
    const unrelatedId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Draft retry", issuePrefix: "SUP" });
    await db.insert(issues).values([
      {
        id: ownId, companyId, identifier: "SUP-13326", title: "Stranded draft", status: "blocked",
        unblockDescriptor: {
          owner: "board",
          action: "Run gh pr ready 3158 for paperclipai/paperclip#3158, then republish approval at the ready head via the board merge-arming/republish action",
        },
      },
      {
        id: unrelatedId, companyId, identifier: "SUP-13327", title: "Unrelated blocker", status: "blocked",
        unblockDescriptor: { owner: "board", action: "Review blocker" },
      },
    ]);
    const oldCloseAt = new Date("2026-08-16T00:00:00Z");
    await db.insert(activityLog).values([ownId, unrelatedId].map((id) => ({
      companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
      entityType: "issue", entityId: id, createdAt: oldCloseAt,
      details: { reason: "open_linked_prs_decision_carried:1" },
    })));

    const windowStart = new Date("2026-08-25T00:00:00Z");
    const discoveryCutoff = new Date("2026-08-31T00:00:00Z");
    const rows = await buildDiscoveryQuery(db, windowStart, discoveryCutoff);
    expect(selectLandingCandidates(rows, windowStart, discoveryCutoff).map((row) => row.issue.id)).toEqual([ownId]);
  });

  it("excludes done record-only issues with qualifying landing history", async () => {
    const companyId = randomUUID();
    const recordOnlyDecisionId = randomUUID();
    const recordOnlyRefusalId = randomUUID();
    const repositoryDeliveryId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Record-only discovery", issuePrefix: "RO" });
    await db.insert(issues).values([
      {
        id: recordOnlyDecisionId, companyId, identifier: "SUP-22676", title: "Record-only decision",
        status: "done", deliveryRequirement: "record_only",
      },
      {
        id: recordOnlyRefusalId, companyId, identifier: "SUP-22677", title: "Record-only refusal",
        status: "done", deliveryRequirement: "record_only",
      },
      {
        id: repositoryDeliveryId, companyId, identifier: "SUP-22678", title: "Repository delivery",
        status: "done", deliveryRequirement: "repository_delivery",
      },
    ]);
    const closeAt = new Date("2026-08-26T00:00:00Z");
    await db.insert(activityLog).values([
      {
        companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: recordOnlyDecisionId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1" },
      },
      {
        companyId, actorId: "system:merge-arming", action: "issue.merge_arming_refused_on_close",
        entityType: "issue", entityId: recordOnlyRefusalId, createdAt: closeAt,
        details: { refusalReason: "status:skipped:head_unresolvable" },
      },
      {
        companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: repositoryDeliveryId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1" },
      },
    ]);

    const windowStart = new Date("2026-08-25T00:00:00Z");
    const discoveryCutoff = new Date("2026-08-31T00:00:00Z");
    const rows = await buildDiscoveryQuery(db, windowStart, discoveryCutoff);
    const discoveredIds = selectLandingCandidates(rows, windowStart, discoveryCutoff).map((row) => row.issue.id);
    expect(discoveredIds).toContain(repositoryDeliveryId);
    expect(discoveredIds).not.toContain(recordOnlyDecisionId);
    expect(discoveredIds).not.toContain(recordOnlyRefusalId);
  });

  // SUP-25669: a done_transition_guard_skipped allowance is bounded to the
  // close that wrote it. A stamped row whose closeStatusVersion no longer
  // equals the card's statusVersion predates the card's last status change
  // (reopen, later close, assignment-triggered bump) and must not satisfy the
  // later state — it is not a landing candidate. Unstamped legacy rows keep
  // the pre-stamp behaviour.
  it("excludes a decision-carried skip stamped before the card's latest status change (SUP-25669)", async () => {
    const companyId = randomUUID();
    const staleId = randomUUID();
    const freshId = randomUUID();
    const legacyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stale skip bound", issuePrefix: "SS" });
    await db.insert(issues).values([
      // The card closed at statusVersion 2 via the waiver, then changed status
      // again (reopen and re-close): current version 3, row stamp 2 = stale.
      { id: staleId, companyId, identifier: "SS-25669a", title: "Stale skip", status: "done", statusVersion: 3 },
      // Closed at the current statusVersion: the stamp matches, still fresh.
      { id: freshId, companyId, identifier: "SS-25669b", title: "Fresh skip", status: "done", statusVersion: 3 },
      // Written before the stamp existed: tolerated as before.
      { id: legacyId, companyId, identifier: "SS-25669c", title: "Legacy skip", status: "done", statusVersion: 3 },
    ]);
    const closeAt = new Date("2026-08-26T00:00:00Z");
    await db.insert(activityLog).values([
      {
        companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: staleId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1", closeStatusVersion: 2 },
      },
      {
        companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: freshId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1", closeStatusVersion: 3 },
      },
      {
        companyId, actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: legacyId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1" },
      },
    ]);

    const windowStart = new Date("2026-08-25T00:00:00Z");
    const discoveryCutoff = new Date("2026-08-31T00:00:00Z");
    const rows = await buildDiscoveryQuery(db, windowStart, discoveryCutoff);
    const discoveredIds = selectLandingCandidates(rows, windowStart, discoveryCutoff).map((row) => row.issue.id);
    expect(discoveredIds).toContain(freshId);
    expect(discoveredIds).toContain(legacyId);
    expect(discoveredIds).not.toContain(staleId);
  });
});
