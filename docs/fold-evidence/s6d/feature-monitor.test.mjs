import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { runFeatureMonitor } from "./feature-monitor.mjs";

async function fixture(flags, brokenPath, run) {
  const server = createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/instance/settings/experimental") return send(200, flags);
    if (req.url === brokenPath) return send(404, { error: "deliberately broken fixture" });
    if (req.url === "/api/companies/company-1/tools/gallery") return send(200, { apps: [{ slug: "dreamdata" }] });
    if (req.url === "/api/issues/issue-1/interactions") return send(200, [{ kind: "request_decision_view" }]);
    if (req.url === "/api/heartbeat-runs/run-1") return send(200, { contextSnapshot: { paperclipCodeModeEnabled: true } });
    return send(404, { error: "unexpected fixture path" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback fixture did not bind");
  try {
    await run({
      baseUrl: `http://127.0.0.1:${address.port}`,
      companyId: "company-1",
      decisionViewIssueId: "issue-1",
      codeModeRunId: "run-1",
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const allOff = { enableDreamdataConnector: false, enableInteractiveDecisionViews: false, enableCodeMode: false };
const allOn = { enableDreamdataConnector: true, enableInteractiveDecisionViews: true, enableCodeMode: true };

async function runMonitorCli(options) {
  const child = spawn(process.execPath, ["docs/fold-evidence/s6d/feature-monitor.mjs"], {
    env: {
      ...process.env,
      PAPERCLIP_URL: options.baseUrl,
      PAPERCLIP_COMPANY_ID: options.companyId,
      PAPERCLIP_DECISION_VIEW_ISSUE_ID: options.decisionViewIssueId,
      PAPERCLIP_CODE_MODE_RUN_ID: options.codeModeRunId,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once("close", resolve));
  return { code, stdout, stderr };
}

test("monitor passes a healthy loopback fixture with all three flags enabled", async () => {
  await fixture(allOn, null, async (options) => {
    const result = await runFeatureMonitor(options);
    assert.deepEqual(result.probes, ["dreamdata", "interactiveDecisionViews", "codeMode"]);
  });
});

for (const [name, flag, path, expected] of [
  ["Dreamdata", "enableDreamdataConnector", "/api/companies/company-1/tools/gallery", "Dreamdata probe HTTP 404"],
  ["interactive decision view", "enableInteractiveDecisionViews", "/api/issues/issue-1/interactions", "interactive decision view probe HTTP 404"],
  ["Code Mode", "enableCodeMode", "/api/heartbeat-runs/run-1", "Code Mode probe HTTP 404"],
]) {
  test(`${name} fails its enabled probe on HTTP 404`, async () => {
    await fixture({ ...allOff, [flag]: true }, path, async (options) => {
      await assert.rejects(runFeatureMonitor(options), new RegExp(expected));
    });
  });
}

test("pins returned flags and printed JSON for healthy all-on and each individual flag off", async () => {
  for (const [label, flags] of [
    ["all on", allOn],
    ["Dreamdata off", { ...allOn, enableDreamdataConnector: false }],
    ["interactive decision views off", { ...allOn, enableInteractiveDecisionViews: false }],
    ["Code Mode off", { ...allOn, enableCodeMode: false }],
  ]) {
    await fixture(flags, null, async (options) => {
      const probes = [
        ...(flags.enableDreamdataConnector ? ["dreamdata"] : []),
        ...(flags.enableInteractiveDecisionViews ? ["interactiveDecisionViews"] : []),
        ...(flags.enableCodeMode ? ["codeMode"] : []),
      ];
      const result = await runFeatureMonitor(options);
      assert.deepEqual(result, { flags, probes }, `${label} returned value`);
      const cli = await runMonitorCli(options);
      assert.equal(cli.code, 0, `${label} CLI exit: ${cli.stderr}`);
      assert.equal(cli.stderr, "", `${label} CLI stderr`);
      assert.deepEqual(JSON.parse(cli.stdout), { ok: true, flags, probes }, `${label} printed JSON`);
    });
  }
});

test("published monitor CLI exits 1 when flags are true but the behavior probe is 404", async () => {
  await fixture({ ...allOff, enableDreamdataConnector: true }, "/api/companies/company-1/tools/gallery", async (options) => {
    const cli = await runMonitorCli(options);
    assert.equal(cli.code, 1);
    assert.equal(cli.stdout, "");
    assert.equal(cli.stderr, '{"ok":false,"error":"Dreamdata probe HTTP 404"}\n');
    assert.deepEqual(JSON.parse(cli.stderr), { ok: false, error: "Dreamdata probe HTTP 404" });
  });
});
