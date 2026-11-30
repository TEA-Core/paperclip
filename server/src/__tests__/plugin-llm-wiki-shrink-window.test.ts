import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { readShrinkWindowBaselineBytes } from "../../../packages/plugins/plugin-llm-wiki/src/wiki/core.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const NAMESPACE = "plugin_llm_wiki_8f50da974f";
const migrationsDir = new URL("../../../packages/plugins/plugin-llm-wiki/migrations/", import.meta.url);

describeEmbeddedPostgres("LLM Wiki shrink-window baseline SQL", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let ctx!: PluginContext;

  const exec = (text: string, params: unknown[] = []) =>
    (db as unknown as { $client: { unsafe(text: string, params: unknown[]): Promise<Record<string, unknown>[]> } })
      .$client.unsafe(text, params);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-llm-wiki-shrink-window-");
    db = createDb(tempDb.connectionString);
    await exec(`CREATE SCHEMA IF NOT EXISTS ${NAMESPACE}`);
    for (const file of ["001_llm_wiki.sql", "002_paperclip_distillation.sql", "003_spaces.sql"]) {
      await exec(readFileSync(fileURLToPath(new URL(file, migrationsDir)), "utf8"));
    }
    ctx = { db: { namespace: NAMESPACE, query: (text: string, params?: unknown[]) => exec(text, params ?? []) } } as unknown as PluginContext;
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function newScope() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Wiki fixture", issuePrefix: `W${companyId.slice(0, 6)}` });
    return { companyId, wikiId: "default", spaceId: randomUUID(), path: "wiki/concepts/page.md" };
  }

  async function ensureSpace(scope: { companyId: string; wikiId: string; spaceId: string }) {
    await exec(
      `INSERT INTO ${NAMESPACE}.wiki_spaces (id, company_id, wiki_id, slug, display_name)
       VALUES ($1::uuid, $2, $3, $1::uuid::text, 'Fixture') ON CONFLICT (id) DO NOTHING`,
      [scope.spaceId, scope.companyId, scope.wikiId],
    );
  }

  async function addRevision(
    scope: { companyId: string; wikiId: string; spaceId: string; path: string },
    bytes: number,
    hoursAgo: number,
    metadata: Record<string, unknown> = {},
  ) {
    await ensureSpace(scope);
    await exec(
      `INSERT INTO ${NAMESPACE}.wiki_page_revisions (id, company_id, wiki_id, space_id, path, content_hash, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, 'h', $6::jsonb, now() - ($7::float8 * interval '1 hour'))`,
      [randomUUID(), scope.companyId, scope.wikiId, scope.spaceId, scope.path, JSON.stringify({ contentBytes: bytes, ...metadata }), hoursAgo],
    );
  }

  it("uses the largest size inside the 24h window and ignores older revisions", async () => {
    const scope = await newScope();
    await addRevision(scope, 90_000, 30);
    await addRevision(scope, 20_000, 10);
    await addRevision(scope, 12_000, 1);
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(20_000);
  });

  it("does not look past the latest allowShrink override or board UI edit", async () => {
    const scope = await newScope();
    await addRevision(scope, 20_000, 10);
    await addRevision(scope, 12_000, 5, { shrinkOverride: { allowShrink: true } });
    await addRevision(scope, 9_000, 1, { writer: "agent_tool" });
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(12_000);

    await addRevision(scope, 6_000, 0, { writer: "board_ui" });
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(6_000);
  });

  it("counts the replaced page size, so the size at the start of the window is kept", async () => {
    const scope = await newScope();
    await addRevision(scope, 10_000, 48);
    await addRevision(scope, 6_000, 2, { writer: "agent_tool", previousContentBytes: 10_000 });
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(10_000);
  });

  it("ignores the replaced page size on the override or board UI revision that resets the window", async () => {
    const scope = await newScope();
    await addRevision(scope, 6_000, 3, { writer: "agent_tool", previousContentBytes: 10_000 });
    await addRevision(scope, 3_000, 2, { writer: "agent_tool", previousContentBytes: 6_000, shrinkOverride: { allowShrink: true } });
    await addRevision(scope, 2_500, 1, { writer: "agent_tool", previousContentBytes: 3_000 });
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(3_000);

    await addRevision(scope, 1_000, 0, { writer: "board_ui", previousContentBytes: 2_500 });
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(1_000);
  });

  it("is scoped to the company, wiki, space, and path", async () => {
    const scope = await newScope();
    const other = await newScope();
    await addRevision(other, 80_000, 1);
    await addRevision({ ...scope, spaceId: randomUUID() }, 70_000, 1);
    await addRevision({ ...scope, path: "wiki/concepts/other.md" }, 60_000, 1);
    await addRevision({ ...scope, wikiId: "second" }, 50_000, 1);
    await addRevision(scope, 15_000, 1);
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(15_000);
  });

  it("does not mix revisions of another company that shares the same space, wiki, and path", async () => {
    const scope = await newScope();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Wiki fixture 2", issuePrefix: `W${otherCompanyId.slice(0, 6)}` });
    await ensureSpace(scope);
    await addRevision({ ...scope, companyId: otherCompanyId }, 80_000, 1);
    await addRevision({ ...scope, companyId: otherCompanyId }, 1_000, 0, { writer: "board_ui" });
    await addRevision(scope, 15_000, 1);
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(15_000);
  });

  it("cuts the window at 24 hours, for revisions and for the reset override alike", async () => {
    const scope = await newScope();
    await addRevision(scope, 50_000, 24 + 1 / 60);
    await addRevision(scope, 7_000, 24 - 1 / 60);
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(7_000);

    const reset = await newScope();
    await addRevision(reset, 9_000, 24 + 1 / 60, { shrinkOverride: { allowShrink: true } });
    await addRevision(reset, 40_000, 24 - 2 / 60);
    await addRevision(reset, 8_000, 1);
    // The override is outside the window, so it cannot cut off the in-window revisions.
    expect(await readShrinkWindowBaselineBytes(ctx, reset)).toBe(40_000);
  });

  it("returns 0 when no revision carries a recorded size", async () => {
    const scope = await newScope();
    await ensureSpace(scope);
    await exec(
      `INSERT INTO ${NAMESPACE}.wiki_page_revisions (id, company_id, wiki_id, space_id, path, content_hash)
       VALUES ($1, $2, $3, $4, $5, 'h')`,
      [randomUUID(), scope.companyId, scope.wikiId, scope.spaceId, scope.path],
    );
    expect(await readShrinkWindowBaselineBytes(ctx, scope)).toBe(0);
  });
});
