import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { applyPendingMigrations, closeRegisteredClients } from "./client.js";

export const QUIET_TEST_DATABASE_SQL = (databaseName: string) =>
  `ALTER DATABASE "${databaseName}" SET client_min_messages = warning`;

export function testPostgresAdminUrl(): string | undefined {
  const value = process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL?.trim();
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("PAPERCLIP_TEST_POSTGRES_ADMIN_URL must be a PostgreSQL URL");
  }
  return value;
}

export async function checkTestPostgresAdmin(url: string): Promise<void> {
  const sql = postgres(url, { max: 1, connect_timeout: 5, onnotice() {} });
  try { await sql`SELECT 1`; }
  finally { await sql.end({ timeout: 1 }); }
}

export async function startTestPostgresDatabase(adminUrl: string): Promise<{
  connectionString: string;
  cleanup(): Promise<void>;
}> {
  const name = `paperclip_test_${randomUUID().replaceAll("-", "")}`;
  const setting = process.env.PAPERCLIP_TEST_POSTGRES_TEMPLATE;
  const template = setting === "0" ? undefined : setting;
  if (template && !/^paperclip_test_template_[a-f0-9]+$/.test(template)) {
    throw new Error("Invalid disposable test template name");
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const connectionString = url.toString();
  let cleaning: Promise<void> | null = null;
  const cleanup = () => cleaning ??= (async () => {
    const dropAdmin = postgres(adminUrl, { max: 1, connect_timeout: 5, onnotice() {} });
    try {
      await closeRegisteredClients(connectionString, { scope: "database" });
      await dropAdmin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await dropAdmin.end({ timeout: 1 });
    }
  })();
  const setupAdmin = postgres(adminUrl, { max: 1, connect_timeout: 5, onnotice() {} });
  let created = false;
  try {
    await setupAdmin.unsafe(`CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ""}`);
    created = true;
    if (template) {
      // CREATE DATABASE copies schema ACLs, but not the template database's
      // own ACL. Already-receipted migrations cannot restore those grants.
      const grants = await setupAdmin<{ statement: string }[]>`
        SELECT format(
          'GRANT %s ON DATABASE %I TO %s%s',
          acl.privilege_type,
          ${name}::text,
          CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END,
          CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
        ) AS statement
        FROM pg_database AS db,
          LATERAL aclexplode(coalesce(db.datacl, acldefault('d', db.datdba))) AS acl
        WHERE db.datname = ${template}
      `;
      await setupAdmin.unsafe(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC`);
      for (const { statement } of grants) await setupAdmin.unsafe(statement);
    }
    await setupAdmin.unsafe(QUIET_TEST_DATABASE_SQL(name));
  } catch (error) {
    await setupAdmin.end({ timeout: 1 }).catch(() => {});
    if (created) await cleanup();
    throw error;
  }
  await setupAdmin.end({ timeout: 1 });
  try {
    await applyPendingMigrations(connectionString);
    if (template) {
      // The shared test template may have been cloned from paperclip before
      // database ACLs were copied. Migration 0187 is already receipted there,
      // so give the serving role CREATE on this disposable database explicitly.
      const grantAdmin = postgres(adminUrl, { max: 1, connect_timeout: 5, onnotice() {} });
      try {
        await grantAdmin.unsafe(`GRANT CREATE ON DATABASE "${name}" TO paperclip_serving`);
      } finally {
        await grantAdmin.end({ timeout: 1 });
      }
    }
    return { connectionString, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
