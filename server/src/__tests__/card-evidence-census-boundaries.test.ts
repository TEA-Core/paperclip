import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SQL, StringChunk, sql } from "drizzle-orm";
import { companies, createDb, issues, type Db } from "@paperclipai/db";
import { scanCardEvidence } from "../services/card-evidence-census.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

interface TestCard {
  id: string;
  companyId: string;
  identifier: string;
  createdAt: Date;
}

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("card evidence census budget boundaries", () => {
  let db: Db;
  let database: EmbeddedPostgresTestDatabase;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-census-boundaries-");
    db = createDb(database.connectionString);
    await db.execute(sql`create table zz_census_budget_evidence (
      id integer generated always as identity primary key,
      company_id uuid not null,
      issue_id uuid references issues(id),
      run_id uuid,
      next_run_id uuid,
      note text not null default ''
    )`);
    await db.execute(sql`create table zz_census_budget_evidence2 (
      id integer generated always as identity primary key,
      company_id uuid not null,
      issue_id uuid references issues(id),
      run_id uuid,
      note text not null default ''
    )`);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function seedCard() {
    const companyId = randomUUID();
    const prefix = `B${companyId.slice(0, 7).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Boundary decisions", issuePrefix: prefix });
    const card = {
      id: randomUUID(), companyId, identifier: `${prefix}-1`,
      createdAt: new Date("2020-01-01T00:00:00Z"),
    };
    await db.insert(issues).values({
      ...card, title: "Record the decision", status: "in_progress", deliveryRequirement: "record_only",
    });
    return card;
  }

  async function insertRows(card: TestCard, count: number) {
    return db.execute<{ id: number }>(sql`
      insert into zz_census_budget_evidence (company_id, issue_id)
      select ${card.companyId}::uuid, ${card.id}::uuid from generate_series(1, ${count})
      returning id
    `);
  }

  // SQL measures the complete JSON row, including keys and null fields. Use
  // short neutral words, not a huge token that invokes the opaque-token policy.
  async function sizeRows(companyId: string, bytes: number) {
    await db.execute(sql`
      with sizes as (
        select id, ${bytes} - octet_length(to_jsonb(p)::text) + octet_length(note) as payload_bytes
        from zz_census_budget_evidence p where company_id = ${companyId}::uuid
      )
      update zz_census_budget_evidence p
      set note = repeat('n ', sizes.payload_bytes / 2)
        || case when sizes.payload_bytes % 2 = 1 then 'n' else '' end
      from sizes where p.id = sizes.id
    `);
  }

  async function rowBytes(companyId: string) {
    const [row] = await db.execute<{ bytes: number }>(sql`
      select sum(octet_length(to_jsonb(p)::text))::integer as bytes
      from zz_census_budget_evidence p where company_id = ${companyId}::uuid
    `);
    return row!.bytes;
  }

  async function cardBytes(card: TestCard) {
    const [row] = await db.execute<{ bytes: number }>(sql`
      select octet_length(to_jsonb(i)::text) as bytes from issues i where id = ${card.id}::uuid
    `);
    return row!.bytes + await rowBytes(card.companyId);
  }

  it("allows exactly 200 attributed rows per table and refuses row 201", async () => {
    const card = await seedCard();
    await insertRows(card, 200);
    expect(await scanCardEvidence(db, card)).toBeNull();
    await insertRows(card, 1);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  });

  it("enforces the row limit cumulatively across attribution rounds", async () => {
    async function seedAcrossRounds(indirectRows: number) {
      const card = await seedCard();
      const runId = randomUUID();
      await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id)
        select ${card.companyId}::uuid, ${card.id}::uuid, ${runId}::uuid from generate_series(1, 150)`);
      await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
        select ${card.companyId}::uuid, ${runId}::uuid from generate_series(1, ${indirectRows})`);
      return card;
    }

    expect(await scanCardEvidence(db, await seedAcrossRounds(50))).toBeNull();
    expect(await scanCardEvidence(db, await seedAcrossRounds(51))).not.toBeNull();
  });

  it("allows exactly 1 MiB per serialized row and refuses one extra byte", async () => {
    const card = await seedCard();
    await insertRows(card, 1);
    await sizeRows(card.companyId, 1_048_576);
    expect(await rowBytes(card.companyId)).toBe(1_048_576);
    expect(await scanCardEvidence(db, card)).toBeNull();
    await db.execute(sql`update zz_census_budget_evidence set note = note || 'n'
      where company_id = ${card.companyId}::uuid`);
    expect(await rowBytes(card.companyId)).toBe(1_048_577);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  }, 60_000);

  it("allows exactly 32 MiB per card and refuses one extra byte", async () => {
    const card = await seedCard();
    const rows = await insertRows(card, 34);
    await sizeRows(card.companyId, 1_000_000);
    const excess = await cardBytes(card) - 33_554_432;
    expect(excess).toBeGreaterThan(0);
    expect(excess).toBeLessThan(1_000_000);
    const lastId = rows[rows.length - 1]!.id;
    await db.execute(sql`update zz_census_budget_evidence
      set note = left(note, length(note) - ${excess}) where id = ${lastId}`);
    expect(await cardBytes(card)).toBe(33_554_432);
    expect(await scanCardEvidence(db, card)).toBeNull();
    await db.execute(sql`update zz_census_budget_evidence set note = note || 'n' where id = ${lastId}`);
    expect(await cardBytes(card)).toBe(33_554_433);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  }, 60_000);

  it("refuses serialized bytes that value-byte accounting would allow across rounds", async () => {
    const card = await seedCard();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values (${card.companyId}::uuid, ${card.id}::uuid, ${firstRun}::uuid, ${secondRun}::uuid)`);
    await insertRows(card, 32);
    await sizeRows(card.companyId, 1_000_000);
    const roundOne = await cardBytes(card);
    const target = 33_554_432 - roundOne + 1000;
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      values (${card.companyId}::uuid, ${secondRun}::uuid)`);
    await db.execute(sql`
      with sized as (
        select id, ${target} - octet_length(to_jsonb(p)::text) + octet_length(note) as payload_bytes
        from zz_census_budget_evidence p
        where company_id = ${card.companyId}::uuid and issue_id is null
      )
      update zz_census_budget_evidence p
      set note = repeat('n ', sized.payload_bytes / 2)
        || case when sized.payload_bytes % 2 = 1 then 'n' else '' end
      from sized where p.id = sized.id
    `);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  }, 60_000);

  it("transfers each attributed row exactly once across rounds", async () => {
    const card = await seedCard();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values (${card.companyId}::uuid, ${card.id}::uuid, ${firstRun}::uuid, ${secondRun}::uuid)`);
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      select ${card.companyId}::uuid, ${secondRun}::uuid from generate_series(1, 3)`);
    const identities: string[] = [];
    let transferred = 0;
    const counting: Db = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (query: Parameters<Db["execute"]>[0]) => {
            const result = await target.execute(query);
            if (Array.isArray(result)) {
              for (const entry of result) {
                if (typeof entry === "object" && entry !== null && "row_key" in entry && "row" in entry) {
                  const candidate = entry as { tbl: unknown; row_key: unknown; row: unknown };
                  if (candidate.row !== null) {
                    transferred += 1;
                    identities.push(`${String(candidate.tbl)}:${String(candidate.row_key)}`);
                  }
                }
              }
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await scanCardEvidence(counting, card)).toBeNull();
    expect(transferred).toBe(5);
    expect(new Set(identities).size).toBe(identities.length);
  });

  function statementText(query: SQL, includeParams: boolean): string {
    const parts: string[] = [];
    const visit = (node: SQL | readonly unknown[]): void => {
      const chunks: readonly unknown[] = node instanceof SQL ? node.queryChunks : node;
      for (const chunk of chunks) {
        if (chunk instanceof StringChunk) parts.push(...chunk.value);
        else if (chunk instanceof SQL) visit(chunk);
        else if (Array.isArray(chunk)) visit(chunk);
        else if (includeParams && typeof (chunk as unknown) === "string") parts.push(chunk as unknown as string);
      }
    };
    visit(query);
    return parts.join("");
  }

  function censusIdentities(result: unknown, ordered: string[]): void {
    if (Array.isArray(result)) {
      for (const entry of result) {
        if (typeof entry === "object" && entry !== null && "row_key" in entry) {
          const candidate = entry as { tbl: unknown; row_key: unknown };
          const identity = `${String(candidate.tbl)}:${String(candidate.row_key)}`;
          if (!ordered.includes(identity)) ordered.push(identity);
        }
      }
    }
  }

  it("projects no more than the card byte budget across rounds", async () => {
    const card = await seedCard();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values (${card.companyId}::uuid, ${card.id}::uuid, ${firstRun}::uuid, ${secondRun}::uuid)`);
    await insertRows(card, 32);
    await sizeRows(card.companyId, 1_000_000);
    const roundOne = await cardBytes(card);
    const target = 33_554_432 - roundOne + 1000;
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      values (${card.companyId}::uuid, ${secondRun}::uuid)`);
    await db.execute(sql`
      with sized as (
        select id, ${target} - octet_length(to_jsonb(p)::text) + octet_length(note) as payload_bytes
        from zz_census_budget_evidence p
        where company_id = ${card.companyId}::uuid and issue_id is null
      )
      update zz_census_budget_evidence p
      set note = repeat('n ', sized.payload_bytes / 2)
        || case when sized.payload_bytes % 2 = 1 then 'n' else '' end
      from sized where p.id = sized.id
    `);
    const projected: number[] = [];
    const measuring: Db = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (query: Parameters<Db["execute"]>[0]) => {
            const result = await target.execute(query);
            if (Array.isArray(result) && result.some((entry) => typeof entry === "object" && entry !== null && "row_key" in entry)) {
              let bytes = 0;
              for (const entry of result) {
                if (typeof entry === "object" && entry !== null && "row" in entry) {
                  const candidate = entry as { row_bytes: unknown; row: unknown };
                  if (candidate.row !== null) bytes += Number(candidate.row_bytes);
                }
              }
              projected.push(bytes);
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await scanCardEvidence(measuring, card)).not.toBeNull();
    expect(projected).toHaveLength(2);
    expect(projected[0]).toBe(roundOne);
    expect(projected.reduce((total, bytes) => total + bytes, 0)).toBeLessThanOrEqual(33_554_432);
  }, 60_000);

  it("binds the seen identity set once per round for every table branch", async () => {
    const card = await seedCard();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values (${card.companyId}::uuid, ${card.id}::uuid, ${firstRun}::uuid, ${secondRun}::uuid)`);
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      select ${card.companyId}::uuid, ${secondRun}::uuid from generate_series(1, 3)`);
    const shapes: string[] = [];
    const payloads: string[] = [];
    const rounds: string[][] = [];
    const observing: Db = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (query: Parameters<Db["execute"]>[0]) => {
            const result = await target.execute(query);
            if (Array.isArray(result) && result.some((entry) => typeof entry === "object" && entry !== null && "row_key" in entry)) {
              shapes.push(statementText(query as SQL, false));
              payloads.push(statementText(query as SQL, true));
              const identities: string[] = [];
              censusIdentities(result, identities);
              rounds.push(identities);
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await scanCardEvidence(observing, card)).toBeNull();
    expect(shapes).toHaveLength(2);
    for (const shape of shapes) {
      expect(shape.split("with seen(identity) as (").length - 1).toBe(1);
      expect(shape.split("select identity from seen").length - 1).toBeGreaterThan(1);
    }
    expect(payloads[1]!.split(JSON.stringify(rounds[0])).length - 1).toBe(1);
  });

  it("projects no more than the card byte budget on a one-byte overrun", async () => {
    const card = await seedCard();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values (${card.companyId}::uuid, ${card.id}::uuid, ${firstRun}::uuid, ${secondRun}::uuid)`);
    await insertRows(card, 32);
    await sizeRows(card.companyId, 1_000_000);
    const roundOne = await cardBytes(card);
    const target = 33_554_432 - roundOne + 1;
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      values (${card.companyId}::uuid, ${secondRun}::uuid)`);
    await db.execute(sql`
      with sized as (
        select id, ${target} - octet_length(to_jsonb(p)::text) + octet_length(note) as payload_bytes
        from zz_census_budget_evidence p
        where company_id = ${card.companyId}::uuid and issue_id is null
      )
      update zz_census_budget_evidence p
      set note = repeat('n ', sized.payload_bytes / 2)
        || case when sized.payload_bytes % 2 = 1 then 'n' else '' end
      from sized where p.id = sized.id
    `);
    const projected: number[] = [];
    const moved: number[] = [];
    const inner = db.execute.bind(db);
    const measuring: Db = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (query: Parameters<Db["execute"]>[0]) => {
            const result = await target.execute(query);
            if (Array.isArray(result) && result.some((entry) => typeof entry === "object" && entry !== null && "row_key" in entry)) {
              let bytes = 0;
              const rows: unknown[] = [];
              for (const entry of result) {
                if (typeof entry === "object" && entry !== null && "row" in entry) {
                  const candidate = entry as { row_bytes: unknown; row: unknown };
                  if (candidate.row !== null) {
                    bytes += Number(candidate.row_bytes);
                    rows.push(candidate.row);
                  }
                }
              }
              projected.push(bytes);
              const [measured] = await inner<{ bytes: string }>(sql`
                select coalesce(sum(octet_length(v::text)), 0) as bytes
                from jsonb_array_elements(${JSON.stringify(rows)}::jsonb) as v`);
              moved.push(Number(measured!.bytes));
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await scanCardEvidence(measuring, card)).not.toBeNull();
    expect(projected).toHaveLength(2);
    expect(projected[0]).toBe(roundOne);
    expect(projected[1]).toBe(0);
    expect(moved).toEqual(projected);
    const charged = projected.reduce((total, bytes) => total + bytes, 0);
    expect(charged).toBeLessThanOrEqual(33_554_432);
  }, 60_000);

  it("refuses the 201st unique row across two attributed tables", async () => {
    const card = await seedCard();
    const runId = randomUUID();
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id)
      select ${card.companyId}::uuid, ${card.id}::uuid, ${runId}::uuid from generate_series(1, 150)`);
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      select ${card.companyId}::uuid, ${runId}::uuid from generate_series(1, 51)`);
    await db.execute(sql`insert into zz_census_budget_evidence2 (company_id, issue_id)
      values (${card.companyId}::uuid, ${card.id}::uuid)`);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  });

  it("allows convergence in exactly four rounds and refuses a fifth round", async () => {
    const card = await seedCard();
    const runIds = Array.from({ length: 4 }, () => randomUUID());
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, issue_id, run_id, next_run_id)
      values
        (${card.companyId}::uuid, ${card.id}::uuid, ${runIds[0]}::uuid, null),
        (${card.companyId}::uuid, null, ${runIds[0]}::uuid, ${runIds[1]}::uuid),
        (${card.companyId}::uuid, null, ${runIds[1]}::uuid, ${runIds[2]}::uuid),
        (${card.companyId}::uuid, null, ${runIds[2]}::uuid, null)
    `);
    expect(await scanCardEvidence(db, card)).toBeNull();
    await db.execute(sql`update zz_census_budget_evidence set next_run_id = ${runIds[3]}::uuid
      where company_id = ${card.companyId}::uuid and run_id = ${runIds[2]}::uuid`);
    await db.execute(sql`insert into zz_census_budget_evidence (company_id, run_id)
      values (${card.companyId}::uuid, ${runIds[3]}::uuid)`);
    expect(await scanCardEvidence(db, card)).not.toBeNull();
  });
});
