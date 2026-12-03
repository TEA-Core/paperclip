import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  authUsers,
  companies,
  createDb,
  dotAgentBindings,
  mcpOauthClients,
  mcpOauthGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent remove OAuth tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// The fork removes an agent by writing a `deleted` tombstone. Upstream deletes the
// row, and the foreign keys from mcp_oauth_grants.agent_id and
// dot_agent_bindings.agent_id cascade. A tombstone must still end that authority.
describeEmbeddedPostgres("agent service remove ends the agent's OAuth and Dot authority", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-remove-oauth-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("revokes agent-purpose grants and Dot bindings and leaves other grants alone", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Agent OAuth removal", issuePrefix: `R${companyId.slice(0, 7)}` });
    const now = new Date();
    await db.insert(authUsers).values({ id: "operator", name: "Operator", email: "operator@example.invalid", createdAt: now, updatedAt: now });
    await db.insert(mcpOauthClients).values({ id: "dot-client", name: "Dot", redirectUris: ["https://dot.example.invalid/callback"] });
    // Upstream purges only an agent whose termination completed.
    const [removed, kept] = await db.insert(agents).values([
      { companyId, name: "Dot runner", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {},
        status: "terminated", lifecycleState: "terminated" },
      { companyId, name: "Other runner", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {},
        status: "idle" },
    ]).returning();
    const service = agentService(db);
    const grant = (agentId: string | null, purpose: "agent" | "personal") => ({
      companyId, userId: "operator", clientId: "dot-client", resource: "https://paperclip.example.invalid/mcp",
      scopes: ["paperclip:agent"], purpose, agentId,
    });
    const [removedGrant, keptGrant, personalGrant] = await db.insert(mcpOauthGrants)
      .values([grant(removed!.id, "agent"), grant(kept!.id, "agent"), grant(null, "personal")])
      .returning();
    const [binding] = await db.insert(dotAgentBindings)
      .values({ companyId, agentId: removed!.id, operatorId: "operator", grantId: removedGrant!.id, status: "ready" })
      .returning();

    expect((await service.remove(removed!.id))?.status).toBe("deleted");

    const grants = new Map((await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.companyId, companyId)))
      .map((row) => [row.id, row.revokedAt]));
    expect(grants.get(removedGrant!.id)).toBeInstanceOf(Date);
    expect(grants.get(keptGrant!.id)).toBeNull();
    expect(grants.get(personalGrant!.id)).toBeNull();
    const [revokedBinding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, binding!.id));
    expect(revokedBinding).toMatchObject({ status: "revoked", generation: binding!.generation + 1, pairingCodeHash: null });
    expect(revokedBinding!.revokedAt).toBeInstanceOf(Date);
  });
});
