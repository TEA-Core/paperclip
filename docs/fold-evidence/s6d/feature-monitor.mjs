#!/usr/bin/env node
import process from "node:process";
import { pathToFileURL } from "node:url";

export async function runFeatureMonitor(options) {
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const headers = options.cookie ? { cookie: options.cookie } : {};
  async function readJson(name, path) {
    const response = await fetch(`${baseUrl}${path}`, { headers });
    if (!response.ok) throw new Error(`${name} probe HTTP ${response.status}`);
    return response.json();
  }

  const flags = await readJson("experimental settings", "/api/instance/settings/experimental");
  const probes = [];
  if (flags.enableDreamdataConnector === true) {
    if (!options.companyId) throw new Error("PAPERCLIP_COMPANY_ID is required while Dreamdata is enabled");
    const gallery = await readJson("Dreamdata", `/api/companies/${encodeURIComponent(options.companyId)}/tools/gallery`);
    if (!Array.isArray(gallery.apps) || !gallery.apps.some((app) => app.slug === "dreamdata")) {
      throw new Error("Dreamdata probe did not find the enabled connector in Apps gallery");
    }
    probes.push("dreamdata");
  }
  if (flags.enableInteractiveDecisionViews === true) {
    if (!options.decisionViewIssueId) throw new Error("PAPERCLIP_DECISION_VIEW_ISSUE_ID is required while interactive decision views are enabled");
    const interactions = await readJson("interactive decision view", `/api/issues/${encodeURIComponent(options.decisionViewIssueId)}/interactions`);
    if (!Array.isArray(interactions) || !interactions.some((interaction) => interaction.kind === "request_decision_view")) {
      throw new Error("interactive decision view probe did not find the canary interaction");
    }
    probes.push("interactiveDecisionViews");
  }
  if (flags.enableCodeMode === true) {
    if (!options.codeModeRunId) throw new Error("PAPERCLIP_CODE_MODE_RUN_ID is required while Code Mode is enabled");
    const run = await readJson("Code Mode", `/api/heartbeat-runs/${encodeURIComponent(options.codeModeRunId)}`);
    if (run.contextSnapshot?.paperclipCodeModeEnabled !== true) {
      throw new Error("Code Mode probe did not find paperclipCodeModeEnabled=true in the canary run");
    }
    probes.push("codeMode");
  }
  return { flags: {
    enableDreamdataConnector: flags.enableDreamdataConnector === true,
    enableInteractiveDecisionViews: flags.enableInteractiveDecisionViews === true,
    enableCodeMode: flags.enableCodeMode === true,
  }, probes };
}

async function main() {
  if (!process.env.PAPERCLIP_URL) throw new Error("PAPERCLIP_URL is required");
  const result = await runFeatureMonitor({
    baseUrl: process.env.PAPERCLIP_URL,
    cookie: process.env.BOARD_COOKIE,
    companyId: process.env.PAPERCLIP_COMPANY_ID,
    decisionViewIssueId: process.env.PAPERCLIP_DECISION_VIEW_ISSUE_ID,
    codeModeRunId: process.env.PAPERCLIP_CODE_MODE_RUN_ID,
  });
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  });
}
