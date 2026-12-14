import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

test("Tier-2 skill-source reads never reach the public repository", async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env.NODE_ENV;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls += 1; throw new Error("unexpected network request"); };
  process.env.NODE_ENV = "test";
  try {
    await import(`./agent-chat-github.mjs?test=${randomUUID()}`);
    const anonymous = await fetch("https://api.github.com/repos/TEA-Core/paperclip", {
      headers: { Accept: "application/vnd.github+json" },
    });
    assert.equal(anonymous.status, 404);
    assert.equal(networkCalls, 0);
    const anonymousCommit = await fetch("https://api.github.com/repos/TEA-Core/paperclip/commits/fold%2Ftea-patches-v2026.722.0");
    assert.equal(anonymousCommit.status, 404);
    assert.equal(networkCalls, 0);

    const tokenized = await fetch("https://api.github.com/repos/TEA-Core/paperclip", {
      headers: { Authorization: "Bearer paperclip-e2e-signoff-fixture" },
    });
    assert.equal(tokenized.status, 200);
    assert.equal((await tokenized.json()).full_name, "TEA-Core/paperclip");
    const tokenizedCommit = await fetch("https://api.github.com/repos/TEA-Core/paperclip/commits/fixture", {
      headers: { Authorization: "Bearer paperclip-e2e-signoff-fixture" },
    });
    assert.equal(tokenizedCommit.status, 200);
    assert.match((await tokenizedCommit.json()).sha, /^[0-9a-f]{40}$/);
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
  }
});
