import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workProductService } from "../services/work-products.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("work product link author on update (SUP-25804)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const issueId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-work-product-link-author-");
    db = createDb(database.connectionString);
    const projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Test company", issuePrefix: "SUP" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Test project" });
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Test issue" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Assignee" });
  }, 30_000);

  afterAll(async () => { await database?.cleanup(); });

  const board = { authorType: "user" as const, authorUserId: "board-user", authorAgentId: null };
  const agent = { authorType: "agent" as const, authorUserId: null, authorAgentId: agentId };
  const link = {
    type: "pull_request",
    provider: "github",
    title: "PR 7",
    status: "ready_for_review",
    externalId: "TEA-Core/paperclip#7",
    url: "https://github.com/TEA-Core/paperclip/pull/7",
    metadata: { repository: "TEA-Core/paperclip", prNumber: 7 },
  };

  it.each([
    ["repoints it to another PR", {}, {
      externalId: "TEA-Core/paperclip#99",
      url: "https://github.com/TEA-Core/paperclip/pull/99",
      metadata: { repository: "TEA-Core/paperclip", prNumber: 99 },
    }],
    ["adds another PR in metadata", {}, { metadata: { repository: "TEA-Core/paperclip", prNumber: 99 } }],
    ["moves it to another forge host", {}, { url: "https://forge.example/TEA-Core/paperclip/pull/7" }],
    ["drops the URL that pinned its forge host", {}, { url: null }],
    ["revives it from closed", { status: "closed" }, { status: "merged" }],
    ["retypes it into a pull request", { type: "branch" }, { type: "pull_request" }],
    ["switches it to the GitHub provider", { provider: "custom" }, { provider: "github" }],
  ])("hands authorship to a writer who %s", async (_label, initial, patch) => {
    const svc = workProductService(db);
    const product = await svc.createForIssue(issueId, companyId, { ...link, ...board, ...initial });

    expect(await svc.update(product!.id, patch, agent)).toMatchObject(agent);
  });

  it.each([
    ["refreshes metadata for the same PR", { metadata: { ...link.metadata, headSha: "abc123" } }],
    ["marks it merged", { status: "merged" }],
    ["closes it", { status: "closed" }],
    ["retitles it", { title: "Renamed" }],
  ])("keeps the stored author when a writer %s", async (_label, patch) => {
    const svc = workProductService(db);
    const product = await svc.createForIssue(issueId, companyId, { ...link, ...board });

    expect(await svc.update(product!.id, patch, agent)).toMatchObject(board);
  });
});
