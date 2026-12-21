import fs from "node:fs";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { beforeEach } from "vitest";
import { markServerEnvironment } from "@paperclipai/adapter-utils/remote-command-environment";
import os from "node:os";
import path from "node:path";

// Keep the original home available only for read-only host port-lease checks.
process.env.PAPERCLIP_TEST_HOST_HOME ??= process.env.PAPERCLIP_HOME?.trim() || path.join(os.homedir(), ".paperclip");

// Receipt-spool recovery must never scan a developer's instance during tests.
const { home: paperclipTestHome, cleanup: cleanupPaperclipTestHome } = createIsolatedTestHome();
process.env.PAPERCLIP_HOME = paperclipTestHome;
process.env.PAPERCLIP_CONFIG = path.join(paperclipTestHome, "config.json");
process.env.PAPERCLIP_INSTANCE_ID = `vt-${process.pid}`;
// Setup-file afterAll hooks run before suites drain asynchronous heartbeats.
// Cleanup at worker exit, after all suite teardown, avoids deleting live state.
process.once("exit", cleanupPaperclipTestHome);
markServerEnvironment();

if (!process.env.CODEX_HOME) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-vitest-codex-home-"));
  fs.writeFileSync(path.join(codexHome, "auth.json"), '{"OPENAI_API_KEY":"sk-vitest"}\n', { mode: 0o600 });
  process.env.CODEX_HOME = codexHome;
}

// Allow the local-encrypted secrets provider to auto-generate a master key
// during tests. Individual tests that need to verify the deny-by-default
// behavior explicitly delete this env var.
if (process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION === undefined) {
  process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION = "1";
}

// Keep auto-generated key material inside a throwaway directory owned by this
// suite. The fork resolves every persisted key file from the master key's
// location (PAPERCLIP_SECRETS_MASTER_KEY_FILE, defaulting to
// /etc/paperclip/secrets), so a suite that creates a secret without pinning
// this path writes a real key file at the shared default. That file then
// outlives the suite and is visible to every later suite on the same runner,
// which makes secret-provider-registry.test.ts (it asserts the default-path
// behavior with no key file present) pass or fail purely on suite ordering.
// Suites that need their own directory still override this value.
if (process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE === undefined) {
  const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-vitest-secrets-"));
  process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsDir, "master.key");
}

// Upstream route fixtures sign agent-configuration revisions with the decision
// signing key, which the fork refuses to auto-generate unless allowed. The key
// file lives beside the throwaway master key above. Suites that verify the
// deny-by-default behavior explicitly delete this env var.
if (process.env.PAPERCLIP_DECISION_SIGNING_ALLOW_KEY_GENERATION === undefined) {
  process.env.PAPERCLIP_DECISION_SIGNING_ALLOW_KEY_GENERATION = "1";
}

// The automatic Tailscale HTTPS default (PAP-17158) probes for a real host
// broker socket, so leaving it enabled would make every test that starts a
// service named `paperclip-dev` behave differently on a broker-capable host
// than on CI. Tests that exercise the default opt in explicitly.
if (!process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS) {
  process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS = "off";
}

beforeEach(async () => {
  const { invalidateInstanceSettingsCache } = await import("../services/instance-settings-cache.js");
  invalidateInstanceSettingsCache();
});
