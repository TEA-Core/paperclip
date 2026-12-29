import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { LINK_PREVIEW_BATCH_LIMIT, MUSE_ASSET_VERSION, MUSE_PUBLIC_ROUTES } from "@paperclipai/shared";
import { COMPANY_IMPORT_TRANSFERS_ROUTE_PATH } from "@paperclipai/shared/company-import-transfer";
import { createIssueSchema, gitCommitShaSchema, PUBLIC_MCP_PATH } from "@paperclipai/shared";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { z } from "zod";
import { PaperclipApiClient } from "../../../packages/mcp-server/src/client.js";
import { createToolDefinitions } from "../../../packages/mcp-server/src/tools.js";
import { errorHandler } from "../middleware/index.js";
import { COMPANY_IMPORT_ROUTE_PATH } from "../routes/company-import-paths.js";
import { OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH } from "../services/tool-access.js";
import { applyPluginSettingsVisibility, buildOpenApiDocument, buildOpenApiSpec, openApiRoutes } from "../routes/openapi.js";
import { mcpDiscoveryDocuments } from "../services/public-mcp/discovery.js";
import {
  GITHUB_INSTALLATION_PERMISSION_LEVELS,
  GITHUB_INSTALLATION_PERMISSION_NAMES,
} from "../routes/agent-github-tokens-schemas.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROUTES_DIR = path.resolve(__dirname, "../routes");

const apiPrefixes: Record<string, string> = {
  "access.ts": "/api",
  "activity.ts": "/api",
  "adapters.ts": "/api",
  "agent-github-tokens.ts": "/api",
  "agents.ts": "/api",
  "agent-project-access.ts": "/api",
  "agent-permission-grants.ts": "/api",
  "agent-interaction-permissions.ts": "/api",
  "agent-commentary.ts": "/api",
  "agent-chat-messages.ts": "/api",
  "agent-avatars.ts": "/api",
  "agent-profile-avatar.ts": "/api",
  "announcements.ts": "/api",
  "ai-connections.ts": "/api",
  "microsoft-foundry.ts": "/api",
  "foundry-mcp.ts": "/api",
  "decision-models.ts": "/api",
  "agent-observability.ts": "/api",
  "fast-responses.ts": "/api",
  "prompt-injection-prevention.ts": "/api",
  "attention.ts": "/api",
  "approvals.ts": "/api",
  "assets.ts": "/api",
  "auth.ts": "/api/auth",
  "board-chat.ts": "/api",
  "browser-use.ts": "/api",
  "mcp-apps.ts": "/api",
  "mcp-skills.ts": "/api",
  "built-in-agents.ts": "/api",
  "chat-channels.ts": "/api",
  "slack-tools.ts": "/api",
  "email.ts": "/api",
  "cloud-inference.ts": "/api",
  "onboarding-telemetry.ts": "/api",
  "customer-success.ts": "/api/customer-success/v1",
  "companies.ts": "/api/companies",
  "company-skills.ts": "/api",
  "company-skill-policy.ts": "/api",
  "computer-file-uploads.ts": "/api",
  "connection-intents.ts": "/api",
  "connection-event-wake.ts": "/",
  "photon-link-previews.ts": "/",
  "ephemeral-enrollment.ts": "/api",
  "costs.ts": "/api",
  "dashboard.ts": "/api",
  "dot-runner.ts": "/api",
  "muse.ts": "/api",
  "muse-qualification.ts": "/api",
  "grok-bot.ts": "/api",
  "decision-queues.ts": "/api",
  "decisions.ts": "/api",
  "decision-training.ts": "/api",
  "diagnostics.ts": "/api",
  "dispatch-quiesce.ts": "/api",
  "environments.ts": "/api",
  "execution-workspaces.ts": "/api",
  "task-workspaces.ts": "/api",
  "file-resources.ts": "/api",
  "folders.ts": "/api",
  "goals.ts": "/api",
  "health.ts": "/api/health",
  "headless-channels-schemas.ts": "/api",
  "headless-identity.ts": "/api",
  "headless-queues-events.ts": "/api",
  "ready.ts": "/api/ready",
  "liveness.ts": "/api/liveness",
  "inbox-agent-policy.ts": "/api",
  "inbox-dismissals.ts": "/api",
  "instance-database-backups.ts": "/api",
  "instance-server-metrics.ts": "/api",
  "instance-settings.ts": "/api",
  "issues.ts": "/api",
  "issue-document-batch.ts": "/api",
  "issue-tree-control.ts": "/api",
  "llms.ts": "/api",
  "link-previews.ts": "/api",
  "managed-agent-profiles.ts": "/api",
  "onboarding-seed.ts": "/api",
  "onboarding-chat.ts": "/api",
  "openapi.ts": "/api",
  "plugin-ui-static.ts": "/api",
  "plugins.ts": "/api",
  "projects.ts": "/api",
  "primary-agent.ts": "/api",
  "public-mcp.ts": "/api",
  "project-tools.ts": "/api",
  "release-decisions.ts": "/api",
  "resource-memberships.ts": "/api",
  "remote-agent-profiles.ts": "/api",
  "routines.ts": "/api",
  "routine-suggestions.ts": "/api",
  "secrets.ts": "/api",
  "sidebar-badges.ts": "/api",
  "sidebar-preferences.ts": "/api",
  "recent-tasks.ts": "/api",
  "summary-slots.ts": "/api",
  "status-cards.ts": "/api",
  "records.ts": "/api",
  "records-history.ts": "/api",
  "records-trust.ts": "/api",
  "coordination.ts": "/api",
  "tailscale-connections.ts": "/api",
  "responsibilities.ts": "/api",
  "responsibility-areas.ts": "/api",
  "responsibility-bars.ts": "/api",
  "responsibility-dashboard.ts": "/api",
  "responsibility-summaries.ts": "/api",
  "responsibility-automation.ts": "/api",
  "responsibility-status-reports.ts": "/api",
  "responsibility-metrics.ts": "/api",
  "responsibility-runs.ts": "/api",
  "teams-catalog.ts": "/api",
  "tool-access.ts": "/api",
  "voice-sessions.ts": "/api",
  "tool-gateway.ts": "/api",
  "tool-timings.ts": "/api",
  "user-profiles.ts": "/api",
  "work-sessions.ts": "/api",
  "workspace-preferences.ts": "/api",
  "workload-identity.ts": "/api",
  "agent-setup-progress.ts": "/api",
};

const ROUTE_LITERAL_PATTERN =
  /router\.(get|head|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
const ROUTE_ARRAY_PATTERN = /router\.(get|head|post|put|patch|delete)\(\s*\[([^\]]+)\]/g;
const ROUTER_METHOD_PATTERN = /router\.(get|head|post|put|patch|delete)\(/;
const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);
const explicitOpenApiCoverageExclusions = new Set<string>([
  // Serves the board's sandboxed frame host and parser Worker, not API operations.
  "sandboxed-frame.ts",
]);

const explicitOpenApiOperationCoverageExclusions = new Set([
  // Exact Cloud-control signed action; ordinary board/agent credentials cannot invoke it.
  "POST /api/instance/connector-events/wake",
  "POST /api/instance/ephemeral-enrollment/prepare",
  "GET /api/instance/ephemeral-enrollment/eligibility",
  "POST /api/instance/ephemeral-enrollment/migrate",
  // Muse uses its closed, versioned receiver protocol and dedicated credentials,
  // documented in doc/muse-personal-agent.md and the shared protocol contract.
  // Board connection/qualification management remains in this OpenAPI document.
  ...MUSE_PUBLIC_ROUTES.map(route => `${route.method} ${route.path}`),
  // Inspection uses its own versioned Cloud-permit/managed-run protocol,
  // documented in CUSTOMER-SUCCESS-INSPECTION.md and the shared contract.
  // Ordinary board sessions and agent API keys cannot invoke these endpoints.
  "GET /api/customer-success/v1/run-authority",
  "POST /api/customer-success/v1/read",
  "POST /api/customer-success/v1/read-v2",
  "POST /api/customer-success/v1/read-v3",
  "POST /api/customer-success/v1/run-liveness",
  // OAuth discovery and protocol endpoints have their own metadata contract;
  // browser connection-management operations remain documented in the board API.
  // Markdown rendering of the separately documented assistant setup page.
  "GET /api/mcp/setup.md",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp/paperclip",
  "GET /.well-known/oauth-protected-resource/mcp/runner",
  "GET /.well-known/oauth-authorization-server",
  "POST /mcp/oauth/register",
  "POST /mcp/oauth/device_authorization",
  "GET /mcp/oauth/authorize",
  "POST /mcp/oauth/token",
  "POST /mcp/oauth/revoke",
  "GET /.well-known/oauth-authorization-server/mcp/runner/oauth",
  "POST /mcp/runner/oauth/register",
  "POST /mcp/runner/oauth/device_authorization",
  "GET /mcp/runner/oauth/authorize",
  "POST /mcp/runner/oauth/token",
  "POST /mcp/runner/oauth/revoke",
  // This endpoint is authenticated by the provider signature rather than by a
  // Paperclip board/agent credential. It intentionally stays out of the public
  // board API document, while this exact exclusion keeps route coverage honest.
  "POST /api/chat-webhooks/agentmail/{publicId}",
  "POST /api/chat-webhooks/{publicId}/{provider}",
  "POST /api/voice-webhooks/{publicId}/events",
  "POST /api/voice-webhooks/{publicId}/tools",
  "GET /p/{token}",
  "GET /p/{token}/card.png",
]);

// The set of contract-first routes whose OpenAPI document leads the mounted
// request handler. The company-and-environment Claude setup-token login routes
// now have request handlers, so the set is empty. A new contract-first route
// belongs here only until its handler lands.
const specOnlyContractFirstRoutes = new Set<string>([]);

function createApp() {
  const app = express();
  app.use("/api", openApiRoutes());
  app.use(errorHandler);
  return app;
}

// Route files may compose paths from shared path constants inside template
// literals; substitute the constants' values before normalizing.
const routePathConstantSubstitutions: Record<string, string> = {
  "${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}": COMPANY_IMPORT_TRANSFERS_ROUTE_PATH,
};

function normalizeExpressPath(routePath: string) {
  let substituted = routePath;
  for (const [placeholder, value] of Object.entries(
    routePathConstantSubstitutions,
  )) {
    substituted = substituted.split(placeholder).join(value);
  }
  return substituted
    .replace(/\*([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/:([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/\/+/g, "/");
}

function resolveMountedPath(file: string, prefix: string, routePath: string) {
  if (file === "connection-event-wake.ts") return routePath;
  if (file === "photon-link-previews.ts") return routePath;
  if (file === "workload-identity.ts" && routePath.startsWith("/oidc/")) return routePath;
  if ((file === "agent-setup-progress.ts" || file === "foundry-mcp.ts") && routePath.startsWith("/api/")) return routePath;
  if (file === "public-mcp.ts" && (routePath.startsWith("/mcp/oauth/") || routePath.startsWith("/.well-known/") || routePath === PUBLIC_MCP_PATH)) return routePath;
  if (
    (file === "chat-channels.ts" || file === "email.ts") &&
    routePath.startsWith("/api/chat-webhooks/")
  ) {
    return routePath;
  }
  if (file === "voice-sessions.ts" && routePath.startsWith("/api/voice-webhooks/")) return routePath;
  if (file === "tool-gateway.ts" && routePath.startsWith("/mcp/gateways/")) {
    return routePath;
  }
  if (
    file === "connection-intents.ts" &&
    (routePath.startsWith("/mcp/") || routePath.startsWith("/runtime-tools/"))
  ) {
    return routePath;
  }
  if ((file === "companies.ts" || file === "health.ts" || file === "liveness.ts" || file === "ready.ts") && routePath === "/") {
    return prefix;
  }
  if (file === "companies.ts" || file === "health.ts") {
    return `${prefix}${routePath}`;
  }
  if (file === "auth.ts") {
    return `${prefix}${routePath === "/" ? "" : routePath}`;
  }
  return `${prefix}${routePath}`;
}

function loadActualRoutes() {
  const routes = new Set<string>();
  const excludedRoutes = new Set<string>();
  const unknownRouteFiles: string[] = [];

  for (const file of fs
    .readdirSync(ROUTES_DIR)
    .filter((entry) => entry.endsWith(".ts"))) {
    if (explicitOpenApiCoverageExclusions.has(file)) continue;
    const prefix = apiPrefixes[file];
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");
    if (!prefix) {
      if (ROUTER_METHOD_PATTERN.test(source)) {
        unknownRouteFiles.push(file);
      }
      continue;
    }

    for (const match of source.matchAll(ROUTE_LITERAL_PATTERN)) {
      const method = match[1].toUpperCase();
      const routePath = match[2];
      const operation = `${method} ${normalizeExpressPath(resolveMountedPath(file, prefix, routePath))}`;
      if (explicitOpenApiOperationCoverageExclusions.has(operation)) {
        excludedRoutes.add(operation);
      } else {
        routes.add(operation);
      }
    }

    for (const match of source.matchAll(ROUTE_ARRAY_PATTERN)) {
      for (const literal of match[2].matchAll(/["'`]([^"'`]+)["'`]/g)) {
        const operation = `${match[1].toUpperCase()} ${normalizeExpressPath(resolveMountedPath(file, prefix, literal[1]))}`;
        if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
        else routes.add(operation);
      }
    }

    if (file === "public-mcp.ts") {
      // The shared gateway mounts these protocol paths for each OAuth resource.
      if (source.includes("mcpDiscoveryDocuments({") && source.includes("router.get(entry.path,")) {
        for (const entry of mcpDiscoveryDocuments({ origin: "https://example.test",
          authorizationOrigin: "https://example.test", profiles: ["personal-mcp", "dot-mcp"] })) {
          const operation = `GET ${entry.path}`;
          if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
      for (const match of source.matchAll(/router\.(get|post)\(oauthPath \+ "([^"]+)"/g)) {
        for (const oauthPath of ["/mcp/oauth", "/mcp/runner/oauth"]) {
          const operation = `${match[1].toUpperCase()} ${oauthPath}${match[2]}`;
          if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
    }
    const variablePaths = file === "dot-runner.ts" ? ["path", "invitePath"]
      : file === "grok-bot.ts" ? ["path"]
      : file === "muse.ts" ? ["path", "invite"]
      : file === "muse-qualification.ts" ? ["path"] : [];
    for (const name of variablePaths) {
      const basePath = new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`).exec(source)?.[1];
      if (!basePath) throw new Error(`${file} ${name} route prefix is missing`);
      const methods = new RegExp(`router\\.(get|post|put|delete)\\(\\s*${name}(?:\\s*\\+\\s*"([^"]+)")?\\s*,`, "g");
      for (const match of source.matchAll(methods)) {
        routes.add(`${match[1].toUpperCase()} ${normalizeExpressPath(prefix + basePath + (match[2] ?? ""))}`);
      }
    }
    if (file === "muse.ts" && /for\s*\(const route of MUSE_PUBLIC_ROUTES\)/.test(source)) {
      for (const route of MUSE_PUBLIC_ROUTES) excludedRoutes.add(`${route.method} ${route.path}`);
    }

    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_ROUTE_PATH")
    ) {
      routes.add("POST /api/companies/import");
    }
    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_TRANSFERS_ROUTE_PATH")
    ) {
      routes.add(`POST /api/companies${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}`);
    }
  }

  return {
    routes,
    excludedRoutes,
    unknownRouteFiles: unknownRouteFiles.sort(),
  };
}

function loadSpecRoutes() {
  const spec = buildOpenApiSpec();
  const routes = new Set<string>();

  for (const [routePath, pathItem] of Object.entries<
    Record<string, Record<string, unknown>>
  >(spec.paths ?? {})) {
    for (const method of Object.keys(pathItem)) {
      if (HTTP_METHODS.has(method)) {
        routes.add(`${method.toUpperCase()} ${routePath}`);
      }
    }
  }

  return { spec, routes };
}

describe("openapi routes", () => {
  it("describes cached link results with the lookup shape and shared batch bound", () => {
    const paths = buildOpenApiSpec().paths;
    const batch = paths["/api/companies/{companyId}/link-previews/cached"].get;
    expect(batch.description).toContain(`at most ${LINK_PREVIEW_BATCH_LIMIT} URLs`);
    const lookupResult = paths["/api/companies/{companyId}/link-preview"].get.responses[200].content["application/json"].schema;
    expect(batch.responses[200].content["application/json"].schema.properties.results.additionalProperties).toEqual(lookupResult);
    expect(lookupResult.properties).toHaveProperty("preview");
    expect(lookupResult.properties).toHaveProperty("maxAgeMs");
  });
  it("tells agents that unpriced usage in cost reports is unknown cost, not zero", () => {
    const paths = buildOpenApiSpec().paths;
    for (const segment of ["summary", "by-agent", "by-agent-model", "by-project"]) {
      const description = paths[`/api/companies/{companyId}/costs/${segment}`].get.description as string;
      expect(description).toContain("unpricedEventCount is above 0");
      expect(description).toContain("never as $0.00");
      expect(description).toContain("GET /api/companies/{companyId}/heartbeat-runs?agentId=<agentId>");
      expect(description).not.toContain("costs/data-quality");
    }
    expect(paths["/api/companies/{companyId}/costs/window-spend"].get.description).toBeUndefined();
  });

  it("tells agents managed-agent profiles are created with the CLI, not a web page", () => {
    const route = buildOpenApiSpec().paths["/api/companies/{companyId}/managed-agent-profiles"];
    for (const operation of [route.get, route.post]) {
      expect(operation.description).toContain("Users only");
      expect(operation.description).toContain("There is no web page");
    }
    expect(route.post.description).toContain("paperclipai managed-agent setup --company-id <companyId>");
    expect(route.post.description).toContain("--acknowledge-retention");
  });

  it("documents the agent Mine inbox read as a person's inbox that requires their user id", () => {
    const operation = buildOpenApiSpec().paths["/api/agents/me/inbox/mine"].get;
    expect(operation.summary).not.toMatch(/current agent/i);
    expect(operation.description).toContain("/<prefix>/inbox/mine");
    expect(operation.description).toContain("not your own work queue");
    const userId = operation.parameters.find((parameter: { name: string; in: string }) => parameter.name === "userId" && parameter.in === "query");
    expect(userId).toMatchObject({ required: true });
  });

  it("documents the export include body so agents can request projects and skills", () => {
    const spec = buildOpenApiSpec();
    for (const path of ["/api/companies/{companyId}/exports", "/api/companies/{companyId}/exports/preview"]) {
      const operation = spec.paths[path].post;
      const body = operation.requestBody.content["application/json"].schema;
      expect(body.properties.include.properties).toMatchObject({ projects: expect.anything(), skills: expect.anything() });
      expect(operation.description).toMatch(/include\.projects/);
    }
  });
  it("documents the safe company import body so agents can preview and resolve agent name conflicts", () => {
    const spec = buildOpenApiSpec();
    for (const path of ["/api/companies/{companyId}/imports/preview", "/api/companies/{companyId}/imports/apply"]) {
      const operation = spec.paths[path].post;
      const body = operation.requestBody.content["application/json"].schema;
      expect(body.required).toEqual(expect.arrayContaining(["source", "target"]));
      expect(body.properties).toMatchObject({ collisionStrategy: expect.anything(), nameOverrides: expect.anything(), include: expect.anything() });
      expect(operation.description).toMatch(/replace/);
    }
  });

  it("advertises record-only disposition as a strict board-only audited operation", () => {
    const operation = buildOpenApiSpec().paths["/api/issues/{id}/record-only-disposition"].post;
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false,
      required: ["disposition", "reason", "expectedStatusVersion"],
      properties: {
        disposition: { enum: ["close_record_only", "cancel_record_only"] },
        reason: { minLength: 1, maxLength: 4000 },
        expectedStatusVersion: { type: "integer", minimum: 0 },
      },
    });
    for (const status of ["200", "400", "403", "404", "409", "422"]) expect(operation.responses).toHaveProperty(status);
  });
  it("documents generic webhook provenance headers and accepted responses without a provider-specific endpoint", () => {
    const spec = buildOpenApiSpec();
    const operation = spec.paths["/api/routine-triggers/public/{publicId}/fire"].post;
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ in: "header", name: "X-Paperclip-Source-Run-Token", required: false }),
      expect.objectContaining({ in: "header", name: "X-Paperclip-Idempotency-Scope", required: false }),
    ]));
    for (const status of ["202", "400", "401", "404", "409", "415", "422"]) expect(operation.responses).toHaveProperty(status);
    expect(operation.requestBody.content).toHaveProperty("application/json");
    expect(spec.paths).not.toHaveProperty("/api/routine-triggers/public/{publicId}/sentry-run-failures");
  });
  it("documents the agent's setup progress routes as needing the checklist's bearer token", () => {
    const spec = buildOpenApiSpec() as any;
    expect(spec.components.securitySchemes.AgentSetupTokenAuth).toMatchObject({ type: "http", scheme: "bearer" });
    for (const [path, method] of [
      ["/api/agent-setup-progress/{id}/checklist", "put"],
      ["/api/agent-setup-progress/{id}/items/{key}", "post"],
      ["/api/agent-setup-progress/{id}/finish", "post"],
      ["/api/agent-setup-progress/{id}/oauth-client", "post"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation.security, `${method} ${path}`).toEqual([{ AgentSetupTokenAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "setup_token" });
      expect(operation.responses).toHaveProperty("401");
    }
    expect(spec.paths["/api/agent-setup-progress/{id}"].get["x-paperclip-authorization"]).toEqual({ actor: "board" });
  });
  it("documents connected-app skill review as board only and file reads as agent-run only", () => {
    const spec = buildOpenApiSpec() as any;
    const files = spec.paths["/api/agents/me/mcp-skills/{skillId}/files"].get;
    expect(files["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true });
    expect(files.security).not.toContainEqual({ BoardSessionAuth: [] });
    expect(spec.paths["/api/companies/{companyId}/mcp-skills/{skillId}/approve"].post["x-paperclip-authorization"]).toEqual({ actor: "board" });
  });

  it.each(["summary", "tasks"])("documents the board-only compact attention %s contract", projection => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths[`/api/companies/{companyId}/attention/${projection}`].get;
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.parameters.filter((parameter: { in: string }) => parameter.in === "query")).toEqual([]);
    const response = operation.responses["200"].content["application/json"].schema;
    expect(response.properties.totalCount).toMatchObject({ type: "integer", minimum: 0 });
    expect(response.properties.generatedAt).toMatchObject({ format: "date-time" });
    expect(response.properties.items).toBeUndefined();
    expect(response.properties.nextCursor).toBeUndefined();
    if (projection === "tasks") expect(response.properties.taskIds).toMatchObject({ type: "array", items: { type: "string", format: "uuid" } });
    for (const code of ["200", "401", "403"]) expect(operation.responses[code]).toBeDefined();
  });

  // Full chat cohort 4: search_api listed the cancel route as open to agents, so an agent tried it and got 403.
  it("documents question cancellation as board-only and points agents to withdraw", () => {
    const spec = buildOpenApiSpec() as any;
    const cancel = spec.paths["/api/issues/{id}/interactions/{interactionId}/cancel"].post;
    expect(cancel["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(cancel.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(cancel.summary).toContain("POST /api/issues/{id}/interactions/{interactionId}/withdraw");
    expect(spec.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"].post["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
  });

  it("points agents to resolve-from-comment to record a person's decline and keeps withdraw for their own obsolete card", () => {
    const spec = buildOpenApiSpec() as any;
    const interaction = "/api/issues/{id}/interactions/{interactionId}";
    for (const summary of [spec.paths[`${interaction}/cancel`].post.summary, spec.paths[`${interaction}/withdraw`].post.summary]) {
      expect(summary).toContain("only for the agent's own obsolete card");
      expect(summary).toContain(`POST ${interaction}/resolve-from-comment`);
      expect(summary).toContain("when the card's resolver policy allows");
      expect(summary).toContain("to accept or decline a confirmation card on the person's explicit instruction");
      expect(summary).toContain("not for question forms or governed approvals");
    }
    expect(spec.paths[`${interaction}/resolve-from-comment`].post.summary).toContain("including a decline of a card the person created");
  });

  it("documents the owned pending-question read as canonical attention items without client scope overrides", () => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths["/api/issues/{id}/pending-questions"].get;
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.parameters.filter((parameter: { in: string }) => parameter.in === "query")).toEqual([]);
    const response = operation.responses["200"].content["application/json"].schema;
    expect(response).toMatchObject({ type: "array", items: { type: "object", properties: {
      sourceKind: { enum: ["issue_thread_interaction"] },
      detail: { properties: { kind: { enum: ["questions"] } } },
    } } });
    for (const code of ["200", "400", "401", "403", "404"]) expect(operation.responses[code]).toBeDefined();
  });

  it.each([
    ["get", "/api/agents/{id}/runtime-state"],
    ["post", "/api/agents/{id}/runtime-state/reset-session"],
    ["get", "/api/agents/{id}/task-sessions"],
    ["post", "/api/issues/{id}/stalled-review-decision"],
    ["post", "/api/companies/{companyId}/agents/connect"],
    ["patch", "/api/companies/{companyId}/agent-identity-policy"],
  ])("documents %s %s as board-only", (method, path) => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths[path][method];
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.responses["403"]).toBeDefined();
  });

  it("documents task-tree controls as board-only and names the human page", () => {
    const spec = buildOpenApiSpec() as any;
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    for (const [path, method] of [
      ["/api/issues/{id}/tree-control/state", "get"],
      ["/api/issues/{id}/tree-control/preview", "post"],
      ["/api/issues/{id}/tree-holds", "get"],
      ["/api/issues/{id}/tree-holds", "post"],
      ["/api/issues/{id}/tree-holds/{holdId}", "get"],
      ["/api/issues/{id}/tree-holds/{holdId}/release", "post"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation.security).toEqual(boardSecurity);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    }
    const create = spec.paths["/api/issues/{id}/tree-holds"].post.description as string;
    expect(create).toContain("Pause subtree");
    expect(create).toContain("/{prefix}/issues/{identifier}");
  });

  it("publishes grant-gated access operations as board_or_agent and keeps member edits board-only", () => {
    const spec = buildOpenApiSpec() as any;
    for (const [path, method, grant] of [
      ["/api/companies/{companyId}/join-requests", "get", "joins:approve"],
      ["/api/companies/{companyId}/join-requests/{requestId}/approve", "post", "joins:approve"],
      ["/api/companies/{companyId}/join-requests/{requestId}/reject", "post", "joins:approve"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation["x-paperclip-authorization"], `${method} ${path}`).toEqual({ actor: "board_or_agent" });
      expect(operation.description).toContain(grant);
    }
    expect(spec.paths["/api/companies/{companyId}/invites"].post.description).toContain("inviteUrl");
    for (const path of [
      "/api/companies/{companyId}/members/{memberId}/permissions",
      "/api/companies/{companyId}/members/{memberId}/role-and-grants",
    ]) {
      expect(spec.paths[path].patch["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(spec.paths[path].patch.description).toContain("/<prefix>/company/settings/members");
    }
    expect(spec.paths["/api/companies/{companyId}/members"].get.description).toContain("/<prefix>/company/settings/members");
  });

  it("documents owned conversation reads and exact revision access separately", () => {
    const spec = buildOpenApiSpec() as any;
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    for (const path of [
      "/api/issues/{id}/decision-receipts",
      "/api/issues/{id}/chat-handoffs",
      "/api/companies/{companyId}/attention/history",
    ]) {
      const operation = spec.paths[path].get;
      expect(operation.security).toEqual(boardSecurity);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      const query = Object.fromEntries(operation.parameters
        .filter((parameter: { in: string }) => parameter.in === "query")
        .map((parameter: { name: string; schema: unknown }) => [parameter.name, parameter.schema]));
      expect(query.cursor).toMatchObject({ type: "string", maxLength: 1000 });
      expect(query.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
      if (path.endsWith("/history")) {
        expect(query.search).toMatchObject({ maxLength: 200 });
        expect(query.outcome).toMatchObject({ maxLength: 40 });
        expect(query.agentId).toMatchObject({ format: "uuid" });
        expect(query.projectId).toMatchObject({ format: "uuid" });
        expect(query.sort).toMatchObject({ enum: ["newest", "oldest"] });
        expect(query.since).toMatchObject({ format: "date-time" });
      } else {
        expect(Object.keys(query).sort()).toEqual(["cursor", "limit"]);
        expect(operation.responses["404"]).toBeDefined();
      }
      for (const code of ["200", "400", "401", "403"]) {
        expect(operation.responses[code]).toBeDefined();
      }
    }

    const revision = spec.paths["/api/issues/{id}/documents/{key}/revisions/{revisionId}"].get;
    expect(revision.security).toEqual([...boardSecurity, { AgentBearerAuth: [] }]);
    const params = Object.fromEntries(revision.parameters.map(
      (parameter: { name: string; schema: unknown }) => [parameter.name, parameter.schema],
    ));
    expect(params.key).toMatchObject({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9_-]*$" });
    expect(params.revisionId).toMatchObject({ type: "string", format: "uuid" });
    for (const code of ["200", "400", "401", "403", "404"]) {
      expect(revision.responses[code]).toBeDefined();
    }
  });

  it("removes Pipelines, Cases, and Case Workflows discovery while retaining Routines", () => {
    const spec = buildOpenApiSpec() as any;
    const paths = Object.keys(spec.paths);
    expect(paths.filter((path) => /pipelines|review-cases|case-events|\/cases(\/|$)|case-handoffs|\/workflows(\/|$)/.test(path))).toEqual([]);
    expect(spec.paths["/api/routines/{id}/run"].post).toBeDefined();
  });

  it("documents anonymous liveness separately from database readiness", () => {
    const spec = buildOpenApiSpec() as any;
    for (const method of ["get", "head"]) {
      const operation = spec.paths["/api/liveness"][method];
      expect(operation.security).toEqual([]);
      expect(operation.responses[503]).toBeDefined();
    }
    expect(Object.keys(spec.paths["/api/liveness"].get.responses[200].content["application/json"].schema.properties))
      .toEqual(["status", "commit"]);
    expect(spec.paths["/api/health"].get.responses[503]).toBeDefined();
  });
  it("documents only writable agent update fields and lifecycle status requests", () => {
    const document = buildOpenApiSpec() as any;
    const properties = document.paths["/api/agents/{id}"].patch.requestBody.content["application/json"].schema.properties;
    expect(properties).not.toHaveProperty("spentMonthlyCents");
    expect(properties.status.enum).toEqual(["paused", "idle", "terminated"]);
    expect(properties).toHaveProperty("name");
    expect(properties).toHaveProperty("budgetMonthlyCents");
  });

  it("documents public Dot pairing capabilities while ordinary consent keeps board authentication", () => {
    const spec = buildOpenApiSpec() as any;
    for (const [method, path] of [
      ["get", "/api/dot-mcp/requests/{id}"],
      ["post", "/api/dot-mcp/requests/{id}/dot-pairing"],
      ["post", "/api/dot-mcp/requests/{id}/dot-pairing/preview"],
    ]) {
      expect(spec.paths[path][method].security).toEqual([]);
      expect(spec.paths[path][method].responses["404"]).toBeDefined();
    }
    expect(spec.paths["/api/mcp/requests/{id}/consent"].post.security).not.toEqual([]);
  });

  it("documents manager-only task privacy hints without protected scope identity", () => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths["/api/issues/{id}/privacy-constraints"].get;
    const schema = operation.responses["200"].content["application/json"].schema;
    expect(schema.properties).toEqual({
      publicBlockedBy: { type: "string", enum: ["parent", "project"], nullable: true },
      leavesPersonalProject: { type: "boolean" },
    });
    expect(schema.required).toEqual(["publicBlockedBy", "leavesPersonalProject"]);
    expect(operation.responses["403"]).toBeDefined();
    expect(operation.responses["404"]).toBeDefined();
  });

  it("documents strict run-attributed feedback and board-or-agent commentary reads", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/companies/{companyId}/agent-commentary"];
    expect(Object.keys(path)).toEqual(["get", "post"]);
    const detail = spec.paths["/api/companies/{companyId}/agent-commentary/{id}"].get;
    for (const read of [path.get, detail]) {
      expect(read.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, { AgentBearerAuth: [] }]);
      expect(read.responses["403"]).toBeDefined();
      expect(read.responses["404"]).toBeDefined();
    }
    expect(path.get.parameters.map((parameter: { name: string }) => parameter.name)).toEqual(
      expect.arrayContaining(["agentId", "kind", "q", "limit", "offset"]),
    );
    const operation = path.post;
    expect(operation.security).toEqual([{ AgentBearerAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true });
    expect(operation.description).toContain("X-Paperclip-Run-Id");
    const body = operation.requestBody.content["application/json"].schema;
    expect(body.additionalProperties).toBe(false);
    expect(Object.keys(body.properties).sort()).toEqual(["body", "idempotencyKey", "kind"]);
    expect(body.properties.body.maxLength).toBe(524288);
    for (const code of ["200", "201"]) {
      const result = operation.responses[code].content["application/json"].schema;
      expect(result.additionalProperties).toBe(false);
      expect(Object.keys(result.properties).sort()).toEqual(["createdAt", "id", "kind", "replayed"]);
    }
    expect(operation.responses["409"]).toBeDefined();
    expect(operation.responses["503"]).toBeDefined();
  });

  it("documents delegated pool management with revision-checked deletion", () => {
    const { spec } = loadSpecRoutes();
    const pools = spec.paths["/api/companies/{companyId}/ai-connection-pools"];
    const remove = spec.paths["/api/companies/{companyId}/ai-connection-pools/{poolId}"].delete;
    const inspection = spec.paths["/api/companies/{companyId}/ai-connection-pools/{poolId}/inspection"].get;
    for (const operation of [pools.get, pools.post, remove, inspection]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, { AgentBearerAuth: [] }]);
    }
    expect(remove.requestBody.required).toBe(true);
    expect(remove.requestBody.content["application/json"].schema).toMatchObject({
      required: ["expectedRevision"], additionalProperties: false,
      properties: { expectedRevision: { type: "integer", minimum: 0, exclusiveMinimum: true } },
    });
    expect(Object.keys(remove.responses)).toEqual(expect.arrayContaining(["200", "400", "401", "403", "404", "409"]));
  });

  it("documents the board-only SUP-25193 landing-proof route with its typed refusals", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/issues/{id}/landing-proof"].post;
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation.requestBody.content["application/json"].schema).toMatchObject({
      required: expect.arrayContaining(["owner", "repo", "pullRequestNumber", "reason"]),
      additionalProperties: false,
    });
    expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(["200", "201", "403", "409", "422"]));
    for (const code of [
      "landing_proof_not_applicable", "landing_proof_wrong_repo", "landing_proof_pr_not_found",
      "landing_proof_pr_not_merged", "landing_proof_pr_closed_unmerged", "landing_proof_sha_mismatch",
      "landing_proof_not_on_base", "landing_proof_unverifiable", "landing_proof_repo_identity_mismatch",
      "landing_proof_not_card_delivery",
    ]) {
      expect(operation.description).toContain(code);
    }
  });

  it("documents masked board-only agent export settings and revision-checked writes", () => {
    const { spec } = loadSpecRoutes();
    const settings = spec.paths["/api/companies/{companyId}/observability"];
    const test = spec.paths["/api/companies/{companyId}/observability/test"].post;
    for (const operation of [settings.get, settings.put, settings.delete, test]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(settings.delete.requestBody.content["application/json"].schema).toMatchObject({ required: ["expectedRevision"], additionalProperties: false });
    expect(test.responses["409"]).toBeDefined();
    expect(JSON.stringify(settings.get.responses)).not.toMatch(/credentialsSecretId|ciphertext|apiKey/);
    expect(test.responses["200"].content["application/json"].schema.properties.source).toMatchObject({ enum: ["control_plane"] });
  });

  it("documents personal board-only announcements and private responses", () => {
    const { spec } = loadSpecRoutes();
    const current = spec.paths["/api/announcements/current"].get;
    const image = spec.paths["/api/announcements/{id}/image"].get;
    const animation = spec.paths["/api/announcements/{id}/animation"].get;
    const dismiss = spec.paths["/api/announcements/{id}/dismiss"].post;
    for (const operation of [current, image, animation, dismiss]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      const success = operation.responses["200"] ?? operation.responses["204"];
      expect(success.headers["Cache-Control"].schema.enum).toEqual(["private, no-store"]);
    }
    expect(current.responses["200"].content["application/json"].schema.nullable).toBe(true);
    expect(Object.keys(image.responses["200"].content)).toEqual(["image/png", "image/jpeg", "image/webp"]);
    expect(dismiss.requestBody.content["application/json"].schema).toMatchObject({
      required: ["companyId"], additionalProperties: false,
    });
    expect(dismiss.description).toContain("viewers may dismiss their own");
  });

  it("tells agents that Agent Chat is always on instead of advertising a retired toggle", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const experimental = res.body.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("Agent Chat is always on");
      expect(operation.description).toContain("enableAgentChat is a retired compatibility key");
      expect(operation.description).toContain("tell them it is already on");
    }
  });

  it("names the Experimental settings page where an instance admin turns a feature on", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const experimental = res.body.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("[Experimental settings](/<prefix>/company/settings/instance/experimental)");
      expect(operation.description).toContain("Agent credentials cannot read or change these settings");
      expect(operation.description).toContain("Decisions via enableDecisions");
    }
  });

  it("names the hosting operator instead of a hidden Experimental settings page", () => {
    const hidden = applyPluginSettingsVisibility(buildOpenApiDocument(), new Set(["instance.experimental"]));
    const experimental = hidden.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("controlled by the hosting operator");
      expect(operation.description).not.toContain("/instance/experimental");
    }
  });

  it("tells agents that archiving keeps a status card and where a person restores it", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const patch = res.body.paths["/api/status-cards/{id}"].patch;
    expect(patch.description).toContain("it is not deleted");
    expect(patch.description).toContain("give them the returned href as a Markdown link");
    expect(patch.description).toContain("Restoring (archived: false) starts a fresh full summary");
  });

  it("tells agents that creating or refreshing a status card only queues the summarizer, so they reply now with its link", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const create = res.body.paths["/api/companies/{companyId}/status-cards"].post;
    expect(create.description).toContain("The response is returned before any summary exists");
    expect(create.description).toContain("reply now with the returned href as a Markdown link");
    const refresh = res.body.paths["/api/status-cards/{id}/refresh"].post;
    expect(refresh.description).toContain("Queues a refresh; it does not return a new summary");
    expect(refresh.description).toContain("Do not sleep or poll for it: reply now that the refresh is queued, with the returned card.href");
  });

  it("documents exact failed-run selection and durable accepted retry responses", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const wake = res.body.paths["/api/agents/{id}/wakeup"].post;
    expect(
      wake.requestBody.content["application/json"].schema.properties
        .failedRunId,
    ).toMatchObject({ type: "string", format: "uuid" });
    expect(wake.responses["202"]).toBeDefined();
    expect(wake.responses["409"]).toBeDefined();
    expect(wake.description).toContain("durable queued/deferred receipt");
  });
  it("documents recovery-rate alert decision queue seed signals", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/decision-queue-seed-rules"].get;
    const schema = operation.responses["200"].content["application/json"].schema;

    expect(schema.items.properties.signal.enum).toContain("recovery_rate_alert");
  });

  it("documents the recovery observability incident-based response contract", () => {
    const { spec } = loadSpecRoutes();
    const operation =
      spec.paths["/api/companies/{companyId}/recovery-observability"].get;
    const schema = operation.responses["200"].content["application/json"].schema;

    expect(schema.required).toEqual([
      "companyId",
      "generatedAt",
      "window",
      "thresholdPercent",
      "weekly",
      "alert",
      "alertArtifactKey",
      "byCause",
      "handoff",
      "perCauseRouting",
    ]);

    const weekly = schema.properties.weekly.items;
    expect(weekly.required).toEqual([
      "weekStart",
      "runs",
      "recoveryActions",
      "recoveryActionRows",
      "ratePercent",
    ]);
    expect(weekly.properties.recoveryActions.description).toContain(
      "Distinct (sourceIssueId, fingerprint) incidents",
    );
    expect(
      weekly.properties.recoveryActionRows.description.toLowerCase(),
    ).toContain("raw recovery-action rows");
    expect(
      weekly.properties.ratePercent.description.toLowerCase(),
    ).toContain("incidents / runs");

    expect(schema.properties.alert.properties.latestWeek.nullable).toBe(true);
    expect(schema.properties.alertArtifactKey.nullable).toBe(true);
  });
  it("documents the bounded child conformance response shape", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/issues/{id}/children/conformance"].get;
    const schema = operation.responses["200"].content["application/json"].schema;
    expect(schema.required).toEqual(["items", "nextCursor"]);
    expect(schema.properties.items.items.required).toEqual([
      "id",
      "identifier",
      "currentExecutionWorkspace",
      "workProducts",
    ]);
    expect(schema.properties.items.items.properties.currentExecutionWorkspace.properties.deliveryState.enum)
      .toEqual(["merged_via_pr", "merged_by_ancestry", "unmerged", "unknown"]);
    expect(schema.properties.items.items.properties.workProducts.items.required).toContain("type");
  });

  it("advertises the same nested create monitor contract as the MCP adapter and refuses top-level spellings", async () => {
    const response = await request(createApp()).get("/api/openapi.json").expect(200);
    const schema = response.body.paths["/api/companies/{companyId}/issues"].post
      .requestBody.content["application/json"].schema;
    const tool = createToolDefinitions(new PaperclipApiClient({
      apiUrl: "http://localhost:3100/api",
      apiKey: "test-token",
      companyId: "11111111-1111-4111-8111-111111111111",
      agentId: null,
      runId: null,
    })).find((candidate) => candidate.name === "paperclipCreateIssue")!;
    const objectSchema = z.object({
      properties: z.record(z.string(), z.unknown()),
      required: z.array(z.string()).optional(),
      additionalProperties: z.boolean().optional(),
    });
    const nullableSchema = z.object({ anyOf: z.array(z.unknown()) });
    const objectVariant = (value: unknown) => objectSchema.parse(
      nullableSchema.parse(value).anyOf.find((option) => objectSchema.safeParse(option).success),
    );
    const advertised = objectSchema.parse(z.toJSONSchema(tool.schema, { io: "input" }));
    const monitor = schema.properties.executionPolicy.properties.monitor;
    const mcpPolicy = objectVariant(advertised.properties.executionPolicy);
    const mcpMonitor = objectVariant(mcpPolicy.properties.monitor);
    const fields = [
      "nextCheckAt", "notes", "scheduledBy", "kind", "serviceName",
      "externalRef", "timeoutAt", "maxAttempts", "recoveryPolicy",
    ];
    expect(Object.keys(monitor.properties).sort()).toEqual([...fields].sort());
    expect(Object.keys(mcpMonitor.properties).sort()).toEqual([...fields].sort());
    expect(monitor.required).toEqual(["nextCheckAt"]);
    expect(mcpMonitor.required).toEqual(["nextCheckAt"]);
    expect(monitor.additionalProperties).toBe(false);
    expect(mcpMonitor.additionalProperties).toBe(false);
    expect(monitor.properties.maxAttempts).toMatchObject({
      type: "integer", minimum: 0, exclusiveMinimum: true, maximum: 100,
    });
    expect(nullableSchema.parse(mcpMonitor.properties.maxAttempts).anyOf)
      .toContainEqual(expect.objectContaining({ type: "integer", exclusiveMinimum: 0, maximum: 100 }));
    expect(nullableSchema.parse(mcpMonitor.properties.recoveryPolicy).anyOf)
      .toContainEqual(expect.objectContaining({ type: "string", enum: monitor.properties.recoveryPolicy.enum }));
    const nestedMonitor = {
      nextCheckAt: "2099-12-01T12:00:00.000Z",
      serviceName: "deployment-health",
      maxAttempts: 3,
      recoveryPolicy: "escalate_to_board",
    };
    expect(tool.schema.parse({ title: "Monitor", executionPolicy: { monitor: nestedMonitor } }))
      .toMatchObject({ executionPolicy: { monitor: nestedMonitor } });
    expect(schema.additionalProperties).toBe(false);
    expect(advertised.additionalProperties).toBe(false);
    for (const [field, value] of Object.entries({
      monitorNextCheckAt: nestedMonitor.nextCheckAt,
      monitorRecoveryPolicy: nestedMonitor.recoveryPolicy,
      monitorServiceName: nestedMonitor.serviceName,
      monitorMaxAttempts: nestedMonitor.maxAttempts,
    })) {
      expect(schema.properties).not.toHaveProperty(field);
      expect(advertised.properties).not.toHaveProperty(field);
      const parsed = tool.schema.safeParse({ title: "Monitor", [field]: value });
      expect(parsed.success).toBe(false);
      if (!parsed.success) expect(parsed.error.message).toContain(field);
    }
  });

  it("rejects the same create monitor and title values in the served schema as the runtime validator", async () => {
    const response = await request(createApp()).get("/api/openapi.json").expect(200);
    const schema = response.body.paths["/api/companies/{companyId}/issues"].post
      .requestBody.content["application/json"].schema;
    const monitor = schema.properties.executionPolicy.properties.monitor.properties;
    // ajv and ajv-formats are CJS modules; under this ESM test build the default import holds the module namespace.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const AjvCtor = (Ajv as any).default ?? Ajv;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const applyFormats = (addFormats as any).default ?? addFormats;
    const ajv = new AjvCtor({ strict: false });
    applyFormats(ajv);
    const served = (fragment: unknown, value: unknown) => ajv.validate(fragment as object, value);
    const bodyRule = { anyOf: schema.anyOf };
    const monitorBody = (fields: Record<string, unknown>) => ({
      title: "Monitor",
      executionPolicy: { monitor: { nextCheckAt: "2099-12-01T12:00:00.000Z", ...fields } },
    });
    const cases: Array<[string, unknown, unknown, Record<string, unknown>]> = [
      ["offset nextCheckAt", monitor.nextCheckAt, "2099-12-01T12:00:00+02:00", monitorBody({ nextCheckAt: "2099-12-01T12:00:00+02:00" })],
      ["offset timeoutAt", monitor.timeoutAt, "2099-12-02T12:00:00+02:00", monitorBody({ timeoutAt: "2099-12-02T12:00:00+02:00" })],
      ["whitespace serviceName", monitor.serviceName, "   ", monitorBody({ serviceName: "   " })],
      ["whitespace externalRef", monitor.externalRef, "   ", monitorBody({ externalRef: "   " })],
      ["empty body", bodyRule, {}, {}],
      ["empty title", bodyRule, { title: "" }, { title: "" }],
      ["whitespace title", bodyRule, { title: "   " }, { title: "   " }],
    ];
    for (const [label, fragment, value, body] of cases) {
      expect({ label, served: served(fragment, value) }).toEqual({ label, served: false });
      expect({ label, runtime: createIssueSchema.safeParse(body).success }).toEqual({ label, runtime: false });
    }
    const accepted: Array<[string, unknown, unknown, Record<string, unknown>]> = [
      ["Z nextCheckAt", monitor.nextCheckAt, "2099-12-01T12:00:00.000Z", monitorBody({})],
      ["Z timeoutAt", monitor.timeoutAt, "2099-12-02T12:00:00Z", monitorBody({ timeoutAt: "2099-12-02T12:00:00Z" })],
      ["padded serviceName", monitor.serviceName, " svc ", monitorBody({ serviceName: " svc " })],
      ["padded externalRef", monitor.externalRef, " ref ", monitorBody({ externalRef: " ref " })],
      ["title only", bodyRule, { title: "Task" }, { title: "Task" }],
      ["description only", bodyRule, { title: "", description: "Do it" }, { title: "", description: "Do it" }],
    ];
    for (const [label, fragment, value, body] of accepted) {
      expect({ label, served: served(fragment, value) }).toEqual({ label, served: true });
      expect({ label, runtime: createIssueSchema.safeParse(body).success }).toEqual({ label, runtime: true });
    }
  });

  it("advertises the guarded prepared-task promotion contract to API clients", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const patch = res.body.paths["/api/issues/{id}"].patch;
    const [ordinaryUpdate, promotion] = patch.requestBody.content["application/json"].schema.oneOf;
    expect(ordinaryUpdate.properties).not.toHaveProperty("expectedStatusVersion");
    expect(promotion).toMatchObject({
      properties: {
        status: { enum: ["todo"] },
        expectedStatusVersion: { type: "integer", minimum: 0 },
      },
      required: ["status", "expectedStatusVersion"],
      additionalProperties: false,
    });
    expect(patch.responses["409"]).toBeDefined();
    expect(patch.description).toContain("send exactly status=todo and expectedStatusVersion");
  });
  it("serves the generated OpenAPI document", async () => {
    const res = await request(createApp()).get("/api/openapi.json");

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe("3.0.0");
    expect(res.body.info.title).toBe("Paperclip API");
    expect(res.body.paths["/api/openapi.json"].get.summary).toBe(
      "Get the generated OpenAPI document",
    );
    expect(
      res.body.paths["/api/companies/{companyId}/agents"].get.summary,
    ).toBe("List agents in a company");
    expect(res.body.paths["/api/agents/{id}/keys"].post.summary).toBe(
      "Create an agent API key",
    );
    expect(res.body.components.securitySchemes).toMatchObject({
      BoardSessionAuth: { type: "apiKey", in: "cookie" },
      BoardApiKeyAuth: { type: "http", scheme: "bearer" },
      AgentBearerAuth: { type: "http", scheme: "bearer" },
    });
    expect(res.body.paths["/api/health"].get.security).toEqual([]);
    expect(res.body.paths["/api/mcp/project-tools"].post.security).toEqual([{ AgentRunAuth: [] }]);
    expect(res.body.paths["/api/mcp/project-tools"].post["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true, taskBound: true });
    expect(res.body.paths["/mcp/gateways/{gatewayPublicId}"].post.security).toEqual([]);
    expect(res.body.paths["/api/mcp/gateways/{gatewayPublicId}"]).toBeUndefined();
    expect(res.body.paths["/api/companies"].get.parameters).toContainEqual({
      name: "scope",
      in: "query",
      required: false,
      schema: { type: "string", enum: ["accessible"] },
    });
    expect(res.body.paths["/api/companies"].get.responses["403"]).toBeDefined();
    expect(res.body.paths["/api/companies"].get.responses["400"]).toBeDefined();
    expect(
      res.body.paths["/api/companies"].post.responses["201"],
    ).toBeDefined();
    expect(
      res.body.paths["/api/companies"].post.requestBody.content[
        "application/json"
      ].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
      },
      required: ["name"],
    });
    expect(
      JSON.stringify(res.body.paths["/api/companies"].post.responses),
    ).not.toContain("candidates");
    expect(
      res.body.paths["/api/companies/{companyId}/skills/scan-projects"].post
        .responses["200"].content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        candidates: { type: "array" },
      },
      required: expect.arrayContaining(["candidates"]),
    });
    expect(
      res.body.paths["/api/agents/{id}/keys"].post.requestBody.content[
        "application/json"
      ].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string" },
      },
    });
    expect(
      res.body.paths["/api/companies/{companyId}/folders"].post.responses[
        "201"
      ],
    ).toBeDefined();
    expect(
      Object.keys(
        res.body.paths[
          "/api/issues/{id}/work-products/{workProductId}/review-document"
        ].post.responses,
      ).sort(),
    ).toEqual(["200", "201", "401", "403", "404", "409", "413", "415", "422"]);
    expect(
      res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"]
        .post.summary,
    ).toMatch(/^Withdraw a pending issue thread interaction\. /);
    const createInteraction =
      res.body.paths["/api/issues/{id}/interactions"].post;
    expect(createInteraction.description).toContain(
      "defaults to canonical `anyone`",
    );
    const createInteractionSchema = JSON.stringify(
      createInteraction.requestBody.content["application/json"].schema,
    );
    for (const resolverPolicy of [
      "anyone",
      "not_creator",
      "human_only",
      "board_or_agents",
      "board_only",
    ]) {
      expect(createInteractionSchema).toContain(`\"${resolverPolicy}\"`);
    }
    expect(
      res.body.paths["/api/companies/{companyId}/folders/items/move"].post
        .summary,
    ).toBe("Move an item into or out of a folder");
    const createQueue =
      res.body.paths["/api/companies/{companyId}/decision-queues"].post;
    expect(createQueue.security).toContainEqual({ AgentBearerAuth: [] });
    expect(createQueue.responses["200"]).toBeDefined();
    expect(createQueue.responses["201"]).toBeDefined();
    expect(
      createQueue.requestBody.content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        key: { type: "string", minLength: 1, maxLength: 80 },
        title: { type: "string", minLength: 1, maxLength: 120 },
      },
      required: ["key", "title"],
    });
    const updateTriage =
      res.body.paths[
        "/api/companies/{companyId}/decision-triage/{sourceKind}/{sourceId}"
      ].put;
    expect(updateTriage.responses["422"]).toBeDefined();
    expect(
      updateTriage.requestBody.content["application/json"].schema.properties,
    ).toMatchObject({
      decideBy: { nullable: true },
      snoozedUntil: { type: "string", format: "date-time", nullable: true },
    });
    expect(JSON.stringify(res.body.paths["/api/tool-gateway/tools"].get)).not.toContain("sessionToken");
    expect(JSON.stringify(res.body.paths["/api/tool-gateway/tools/call"].post)).not.toContain("sessionToken");
    expect(res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"]).toBeDefined();
    expect(res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"].post.summary).toContain(
      "Withdraw a pending issue thread interaction. For agents, withdraw is only for the agent's own obsolete card",
    );
    expect(res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"].post.responses["409"]).toBeDefined();
    expect(res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"].post.responses["403"]).toBeDefined();
  });

  it("serves the future-monitor loss activity contract advertised by MCP", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    expect(res.status).toBe(200);
    const api = res.body.paths["/api/issues/{id}/activity"].get.responses["200"]
      .content["application/json"].schema.items.oneOf[0];
    const tool = createToolDefinitions(new PaperclipApiClient({
      apiUrl: "http://localhost:3100/api", apiKey: "test-token", companyId: null, agentId: null, runId: null,
    })).find((candidate) => candidate.name === "paperclipListIssueActivity");
    expect(tool?.outputSchema).toBeDefined();
    const output = z.toJSONSchema(tool!.outputSchema!);
    const required = ["identifier", "previousNextCheckAt", "recoveryPolicy", "reason", "notes"];
    const actorType = { type: "string", enum: ["agent", "user", "system", "plugin"] };
    const previousNextCheckAt = { type: "string", format: "date-time" };
    const recoveryPolicy = { type: "string", enum: ["wake_owner", "create_recovery_issue", "escalate_to_board"] };
    const reason = "cleared_by_close_future_check";
    expect(api.properties.details).toMatchObject({
      required, properties: { previousNextCheckAt, recoveryPolicy: { ...recoveryPolicy, nullable: true }, reason: { enum: [reason] } },
    });
    expect(api.properties.actorType).toEqual(actorType);
    expect(api.required).toEqual(expect.arrayContaining(["actorType", "actorId", "agentId", "runId", "details"]));
    expect(output).toMatchObject({
      properties: { items: { items: { anyOf: [{
        required: api.required,
        properties: {
          actorType,
          details: { required, properties: {
            previousNextCheckAt,
            recoveryPolicy: { anyOf: [recoveryPolicy, { type: "null" }] },
            reason: { const: reason },
          } },
        },
      }, expect.anything()] } } },
    });
  });

  it("publishes the live rearmExecutionPolicy field on PATCH /api/issues/{id}", () => {
    const { spec } = loadSpecRoutes();
    const schema =
      spec.paths["/api/issues/{id}"].patch.requestBody.content["application/json"]
        .schema.oneOf[0];

    expect(schema.additionalProperties).toBe(false);
    expect(schema.required ?? []).not.toContain("rearmExecutionPolicy");

    const field = schema.properties.rearmExecutionPolicy;
    expect(field).toMatchObject({ type: "boolean" });
    expect(field.description).toContain("assignee agent or a board user");
    expect(field.description).toContain("execution_policy_rearm_conflicts_with_status");
    expect(field.description).toContain("in_review");
  });

  it("publishes the live force, doneTransitionOverride, and deliveryIdentity fields on PATCH /api/issues/{id}", () => {
    const { spec } = loadSpecRoutes();
    const schema =
      spec.paths["/api/issues/{id}"].patch.requestBody.content["application/json"]
        .schema.oneOf[0];

    expect(schema.additionalProperties).toBe(false);
    for (const name of ["force", "doneTransitionOverride", "deliveryIdentity"]) {
      expect(schema.properties[name]).toBeDefined();
      expect(schema.required ?? []).not.toContain(name);
    }

    const force = schema.properties.force;
    expect(force).toMatchObject({ type: "boolean" });
    expect(force.description).toContain("pending_interaction_assignment_pin");
    expect(force.description).toContain("force:true");

    const override = schema.properties.doneTransitionOverride;
    expect(override).toMatchObject({ type: "object", nullable: true });
    expect(override.properties.disposition).toMatchObject({ type: "string" });
    expect(override.properties.reason).toMatchObject({ type: "string" });
    expect(override.required).toEqual(["disposition"]);
    expect(override.description).toContain(
      "upstream-equivalent-fix-no-deliverable-head",
    );
    expect(override.description).toContain("child-delivery-parent-close");
    expect(override.description).toContain("merged-elsewhere");
    expect(override.description).toContain("control-plane-operation-no-deliverable");
    expect(override.description).toContain("done_transition_missing_delivery");

    const identity = schema.properties.deliveryIdentity;
    expect(identity).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(identity.properties.repo).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(identity.required).toEqual(["repo", "branch", "headSha"]);
    expect(identity.description).toContain("delivery_identity_write_rejected");
    expect(identity.description).toContain("in_review");
  });

  it("pins the delivery-receipt-recovery headSha to exactly 40 lowercase hex characters (M6)", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/issues/{id}/delivery-receipt-recovery"].post;
    const headSha = operation.requestBody.content["application/json"].schema.properties.headSha;
    expect(headSha.pattern).toBe("^[0-9a-f]{40}$");
    expect(headSha.type).toBe("string");
    const mirror = new RegExp(headSha.pattern);
    expect(mirror.test("a".repeat(40))).toBe(true);
    for (const value of [
      "a".repeat(39),
      "a".repeat(41),
      "a".repeat(64),
      "a".repeat(65),
      "A".repeat(40),
      "g".repeat(40),
      `${"a".repeat(40)}\n`,
      "",
    ]) {
      expect(mirror.test(value), JSON.stringify(value)).toBe(false);
    }
    expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(["400", "201"]));
  });

  it("documents the deliveryIdentity.headSha pattern the live delivery write applies", () => {
    const { spec } = loadSpecRoutes();
    const headSha =
      spec.paths["/api/issues/{id}"].patch.requestBody.content["application/json"].schema.oneOf[0].properties.deliveryIdentity
        .properties.headSha;
    const mirror = new RegExp(headSha.pattern);
    const full = "0123456789abcdef0123456789abcdef01234567";

    for (const value of [
      full,
      full.toUpperCase(),
      "0123456789AbCdEf0123456789aBcDeF01234567",
      `  ${full}\n`,
      "f".repeat(64),
      "F".repeat(64),
      "abc1234",
      "g".repeat(40),
      `${full}0`,
      `${full} trailing`,
      "",
    ]) {
      expect(mirror.test(value), JSON.stringify(value)).toBe(gitCommitShaSchema.safeParse(value).success);
    }
  });

  it("publishes delegated chat configuration and human-only confirmation boundaries", () => {
    const { spec } = loadSpecRoutes();
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    const operations = [
      ["get", "/api/companies/{companyId}/chat-endpoints"],
      ["post", "/api/companies/{companyId}/chat-endpoints"],
      ["get", "/api/chat-endpoints/{endpointId}"],
      ["get", "/api/chat-endpoints/{endpointId}/github/configuration"],
      ["put", "/api/chat-endpoints/{endpointId}/github/configuration"],
      ["post", "/api/chat-endpoints/{endpointId}/github/verify"],
      ["put", "/api/chat-endpoints/{endpointId}/github/progress"],
      ["get", "/api/chat-endpoints/{endpointId}/github/reviews"],
      ["get", "/api/chat-endpoints/{endpointId}/github/personal-connections"],
      ["post", "/api/chat-endpoints/{endpointId}/github/identity"],
      ["post", "/api/chat-endpoints/{endpointId}/github/people/lookup"],
      ["post", "/api/chat-endpoints/{endpointId}/github/registration"],
      ["post", "/api/chat-endpoints/{endpointId}/github/app"],
      ["post", "/api/chat-endpoints/{endpointId}/github/repositories/refresh"],
      ["patch", "/api/chat-endpoints/{endpointId}"],
      ["post", "/api/chat-endpoints/{endpointId}/setup"],
      ["post", "/api/chat-endpoints/{endpointId}/setup-secret"],
      ["post", "/api/chat-endpoints/{endpointId}/test"],
      ["post", "/api/chat-endpoints/{endpointId}/photon/inspect"],
      ["get", "/api/chat-endpoints/{endpointId}/resources"],
      ["put", "/api/chat-endpoints/{endpointId}/resources"],
      ["get", "/api/chat-endpoints/{endpointId}/principals"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link-intent",
      ],
      [
        "delete",
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link",
      ],
      ["get", "/api/chat-identity-links/preview"],
      ["post", "/api/chat-identity-links/confirm"],
      ["get", "/api/chat-endpoints/{endpointId}/conversations"],
      ["get", "/api/chat-endpoints/{endpointId}/activity"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay",
      ],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay",
      ],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve",
      ],
      ["post", "/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications",
      ],
      ["get", "/api/issues/{issueId}/chat-binding"],
      [
        "get",
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications/{publicationId}/status",
      ],
    ] as const;

    const humanOnly = new Set([
      "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay",
      "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay",
      "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications",
      "/api/chat-endpoints/{endpointId}/github/identity", "/api/chat-identity-links/preview", "/api/chat-identity-links/confirm",
      "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve", "/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve",
    ]);
    for (const [method, routePath] of operations) {
      const operation = spec.paths[routePath]?.[method];
      expect(
        operation,
        `${method.toUpperCase()} ${routePath} is documented`,
      ).toBeDefined();
      expect(
        operation.security,
        `${method.toUpperCase()} ${routePath} retains its actor boundary`,
      ).toEqual(humanOnly.has(routePath) ? boardSecurity : [...boardSecurity, { AgentBearerAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({
        actor: humanOnly.has(routePath) ? "board" : "board_or_agent",
      });
      expect(operation.tags).toContain("chat-channels");
    }

    const create = spec.paths["/api/companies/{companyId}/chat-endpoints"].post;
    expect(create.responses["201"]).toBeDefined();
    expect(create.requestBody.content["application/json"].schema).toMatchObject(
      {
        type: "object",
        additionalProperties: false,
        properties: {
          provider: {
            type: "string",
            enum: ["slack", "github", "discord", "microsoft-teams", "telegram", "speko", "imessage-photon"],
          },
          assignedAgentId: { type: "string", format: "uuid" },
        },
        required: ["provider", "assignedAgentId"],
      },
    );

    const endpointResponse =
      spec.paths["/api/chat-endpoints/{endpointId}"].get.responses["200"]
        .content["application/json"].schema;
    expect(endpointResponse).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        assignedAgentId: { type: "string", format: "uuid" },
        status: {
          type: "string",
          enum: [
            "draft",
            "verifying",
            "active",
            "paused",
            "attention",
            "revoked",
            "archived",
          ],
        },
        capabilities: { type: "object", additionalProperties: false },
        setup: { type: "object", additionalProperties: false },
      },
    });
    expect(JSON.stringify(endpointResponse)).not.toContain('"credentials":');
    expect(JSON.stringify(endpointResponse)).not.toContain("privateKey");
    expect(JSON.stringify(endpointResponse)).not.toContain("signingSecret");
    expect(
      endpointResponse.properties.setup.properties.callbacksNeedUpdate,
    ).toEqual({ type: "boolean" });
    expect(
      endpointResponse.properties.setup.properties.callbackSurfaces.properties
        .events.properties.status.enum,
    ).toEqual(["current", "stale", "unverified"]);

    const setup = spec.paths["/api/chat-endpoints/{endpointId}/setup"].post;
    const setupResponse = setup.responses["200"].content["application/json"].schema;
    expect((setupResponse.oneOf ?? setupResponse.anyOf)[1].properties.requiredUserAction.properties.kind.enum).toEqual(["enter_credentials"]);
    expect(setup.description).toContain("without changing credentials");
    expect(
      setup.requestBody.content["application/json"].schema.properties.action
        .enum,
    ).toEqual([
      "configure",
      "verify",
      "pause",
      "resume",
      "reconnect",
      "remove",
    ]);
    expect(setup.description).toContain(
      "Discord: `applicationId`, `guildId`, `botToken`",
    );
    expect(setup.responses["409"]).toBeDefined();
    expect(setup.responses["422"]).toBeDefined();
    expect(setup.responses["502"]).toBeDefined();
    expect(setup.responses["503"]).toBeDefined();

    const photon = spec.paths["/api/chat-endpoints/{endpointId}/photon/inspect"].post;
    expect(photon.requestBody.content["application/json"].schema.required).toEqual([
      "projectId", "projectSecret",
    ]);
    const photonResponse = photon.responses["200"].content["application/json"].schema;
    expect(photonResponse.properties.allocation.enum).toEqual(["dedicated", "shared"]);
    expect(photonResponse.properties.lines.items.additionalProperties).toBe(false);
    expect(JSON.stringify(photonResponse)).not.toMatch(/projectSecret|token/);
    expect(photon.responses["422"]).toBeDefined();
    expect(photon.responses["429"]).toBeDefined();
    expect(photon.responses["502"]).toBeDefined();
    expect(photon.responses["503"]).toBeDefined();

    const setupSecret =
      spec.paths["/api/chat-endpoints/{endpointId}/setup-secret"].post;
    const secretHandoff = setupSecret.responses["200"].content["application/json"].schema;
    expect(secretHandoff.properties.requiredUserAction.properties.kind.enum).toEqual(["enter_credentials"]);
    expect(secretHandoff.properties).not.toHaveProperty("webhookSecret");
    expect(setupSecret.description).toContain("without rotating or reading");
    expect(
      setupSecret.responses["201"].content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["webhookSecret", "credentialRotationId"],
    });
    expect(setupSecret.responses["409"]).toBeDefined();
    expect(setupSecret.responses["422"]).toBeDefined();

    const resolveAction =
      spec.paths["/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve"]
        .post;
    expect(
      resolveAction.requestBody.content["application/json"].schema.properties
        .action.enum,
    ).toEqual(["mark_delivered", "retry_anyway", "cancel"]);
    expect(resolveAction.responses["409"]).toBeDefined();
    expect(resolveAction.responses["422"]).toBeDefined();

    const activity =
      spec.paths["/api/chat-endpoints/{endpointId}/activity"].get.responses[
        "200"
      ].content["application/json"].schema.oneOf[0].items;
    expect(activity.properties.actionType.enum).toEqual([
      "slash_task_start",
      "provider_effect",
      "github_webhook_ingress",
      "slack_session_sync",
      "slack_session_stop",
    ]);
    const fileTransfer = activity.properties.fileTransfer;
    expect(fileTransfer).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["provider", "phase", "filename", "version"],
      properties: {
        provider: { type: "string", enum: ["microsoft-teams"] },
        version: { type: "integer", minimum: 0, exclusiveMinimum: true },
      },
    });
    expect(Object.keys(fileTransfer.properties).sort()).toEqual([
      "expiresAt",
      "filename",
      "phase",
      "provider",
      "version",
    ]);
    expect(fileTransfer.properties.phase.enum).toHaveLength(15);
    const boardSend =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications"
      ].post;
    expect(boardSend.responses["409"]).toBeDefined();
    expect(boardSend.responses["422"]).toBeDefined();
    expect(boardSend.description).toContain(
      "chat_board_send_attachments_already_bound",
    );
    expect(boardSend.description).toContain(
      "Other errors do not establish non-delivery",
    );
    const batchStatus =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications/{publicationId}/status"
      ].get.responses["200"].content["application/json"].schema;
    expect(batchStatus.required).toEqual(
      expect.arrayContaining([
        "publication",
        "parts",
        "total",
        "published",
        "awaitingConsent",
        "declined",
        "expired",
        "cancelled",
        "settled",
        "canDismiss",
      ]),
    );
    expect(batchStatus.properties.parts.items.properties.fileTransfer).toEqual(
      fileTransfer,
    );
    expect(batchStatus.properties.publication.properties.state.enum).toContain(
      "awaiting_consent",
    );
    const resolvePublication =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve"
      ].post.requestBody.content["application/json"].schema;
    expect(resolvePublication.properties.fileTransfer).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["phase", "version"],
      properties: {
        phase: { enum: fileTransfer.properties.phase.enum },
        version: { type: "integer", minimum: 0, exclusiveMinimum: true },
      },
    });
    expect(JSON.stringify(batchStatus)).not.toMatch(
      /uploadUrl|privateState|tokenSha256|credentialFingerprint/,
    );

    const replaceResources =
      spec.paths["/api/chat-endpoints/{endpointId}/resources"].put;
    expect(
      replaceResources.requestBody.content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["resources"],
    });
    expect(replaceResources.responses["409"]).toBeDefined();
    expect(replaceResources.responses["422"]).toBeDefined();

    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link"
      ].delete.responses["204"],
    ).toBeDefined();
    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay"
      ].post.responses["204"],
    ).toBeDefined();
    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay"
      ].post.responses["204"],
    ).toBeDefined();

    const endpointScopedOperations = operations.filter(
      ([, routePath]) =>
        routePath.includes("{endpointId}") ||
        routePath === "/api/issues/{issueId}/chat-binding",
    );
    for (const [method, routePath] of endpointScopedOperations) {
      expect(
        spec.paths[routePath][method].responses["404"],
        `${method.toUpperCase()} ${routePath} preserves the non-member 404 boundary`,
      ).toBeDefined();
    }

    expect(
      spec.paths["/api/chat-webhooks/{publicId}/{provider}"],
    ).toBeUndefined();
  });

  it("documents session-bound voice authority without durable credentials", () => {
    const {spec} = loadSpecRoutes();
    const start = spec.paths["/api/companies/{companyId}/voice-sessions"].post;
    expect(start.security).toEqual([{BoardSessionAuth: []}]);
    expect(start["x-paperclip-authorization"]).toEqual({actor: "board", sessionBound: true});
    expect(start.requestBody.content["application/json"].schema.required).toEqual(expect.arrayContaining(["endpointId", "idempotencyKey"]));
    expect(start.responses["201"]).toBeDefined();
    expect(JSON.stringify(start.responses)).not.toContain("signingSecret");
    expect(spec.paths["/api/voice-webhooks/{publicId}/tools"]).toBeUndefined();
    expect(spec.paths["/api/voice-webhooks/{publicId}/events"]).toBeUndefined();
    const decision=spec.paths["/api/companies/{companyId}/voice-phone/{endpointId}/incoming/{callId}"].post;
    expect(decision.requestBody.content["application/json"].schema.required).toEqual(expect.arrayContaining(["approve", "approvalCode"]));
  });

  it("documents board-only prompt injection settings and fixed-sample testing", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/prompt-injection-prevention";
    for (const [method, suffix] of [["get", ""], ["put", ""], ["get", "/models"], ["post", "/test"]]) {
      expect(spec.paths[base + suffix][method]["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(spec.paths[base + suffix][method].security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(spec.paths[base].put.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["enabled", "connectionId", "grantId", "model"],
    });
    expect(spec.paths[base + "/test"].post.requestBody.content["application/json"].schema).toMatchObject({
      type: "object", additionalProperties: false, properties: {},
    });
  });

  it("documents Tailscale management as instance-admin operations without credential responses", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/tailscale-connections";
    for (const [path, method] of [[base, "get"], [base, "post"], [base + "/{connectionId}", "delete"],
      [base + "/{connectionId}/device-login", "post"],
      [base + "/{connectionId}/devices", "get"], [base + "/{connectionId}/pairing", "post"], ["/api/tools/oauth/tailscale/callback", "get"]]) {
      const operation = spec.paths[path]?.[method];
      expect(operation).toBeDefined();
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board", instanceAdmin: true });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["403"]).toBeDefined();
    }
    const connection = spec.paths[base].get.responses["200"].content["application/json"].schema.items;
    expect(Object.keys(connection.properties).sort()).toEqual(["companyId", "id", "name", "status"]);
    expect(connection.additionalProperties).toBe(false);
    expect(connection.properties.status.enum).toEqual(["pending", "authorizing", "connecting", "connected", "disconnected", "expired", "error"]);
    const start = spec.paths[base].post;
    expect(start.requestBody.content["application/json"].schema).toMatchObject({ additionalProperties: false,
      properties: { name: { minLength: 1, maxLength: 100 }, connectionId: { format: "uuid" } } });
    expect(start.requestBody.content["application/json"].schema.required ?? []).toEqual([]);
    const session = start.responses["201"].content["application/json"].schema;
    expect(session.required).toEqual(["connection", "expiresAt"]);
    expect(Object.keys(session.properties).sort()).toEqual(["authorizationUrl", "connection", "expiresAt", "needsApproval"]);
    expect(session.properties.expiresAt).toMatchObject({ type: "string", format: "date-time", nullable: true });
    expect(session.properties.authorizationUrl).toMatchObject({ type: "string", format: "uri" });
    expect(session.properties.needsApproval).toEqual({ type: "boolean" });
    expect(session.additionalProperties).toBe(false);
    const progress = spec.paths[base + "/{connectionId}/device-login"].post;
    expect(progress.responses["200"].content["application/json"].schema).toEqual(session);
    expect(progress.requestBody).toBeUndefined();
    for (const response of [start.responses["201"], progress.responses["200"]]) {
      expect(response.headers).toMatchObject({
        "Cache-Control": { schema: { enum: ["no-store"] } },
        "Referrer-Policy": { schema: { enum: ["no-referrer"] } },
      });
    }
    const pairing = spec.paths[base + "/{connectionId}/pairing"].post;
    expect(pairing.requestBody.content["application/json"].schema).toMatchObject({ additionalProperties: false, required: ["deviceId"],
      properties: { deviceId: { minLength: 1, maxLength: 256 }, port: { minimum: 1, maximum: 65535 } } });
    expect(Object.keys(pairing.responses["200"].content["application/json"].schema.properties).sort()).toEqual(["command", "privateKeySecretId", "publicKey"]);
    const callback = spec.paths["/api/tools/oauth/tailscale/callback"].get;
    expect(callback.responses["303"].headers).toMatchObject({ Location: { schema: { type: "string" } }, "Cache-Control": { schema: { enum: ["no-store"] } } });
    expect(callback.parameters).toContainEqual(expect.objectContaining({ in: "query", name: "state", required: true, schema: expect.objectContaining({ maxLength: 128 }) }));
  });

  it("documents board-owned onboarding chat and visible welcome operations", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/chats/{agentRef}/onboarding";
    for (const path of [base, `${base}/greeting`]) {
      const operation = spec.paths[path]?.post;
      expect(operation).toBeDefined();
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"]).toBeDefined();
      expect(operation.responses["403"]).toBeDefined();
      expect(operation.responses["404"]).toBeDefined();
    }
    expect(spec.paths[`${base}/greeting`].post.responses["200"].content["application/json"].schema)
      .toMatchObject({
        type: "object",
        required: ["started", "runId"],
        properties: { started: { type: "boolean" }, runId: { type: "string", nullable: true } },
      });
  });

  it("documents bounded bulk keyed document reads for native discovery", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/issue-documents"].get;
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ in: "query", name: "key", required: true }),
      expect.objectContaining({ in: "query", name: "issueIds", required: true, schema: expect.objectContaining({ type: "string", maxLength: 8000 }) }),
      expect.objectContaining({ in: "query", name: "includeBody", required: false, schema: expect.objectContaining({ enum: ["true", "false"] }) }),
    ]));
    expect(operation.responses["413"]).toBeDefined();
    expect(operation.description).toContain("save_api_response");
  });

  it("covers the mounted server routes exactly", () => {
    const {
      routes: actualRoutes,
      excludedRoutes,
      unknownRouteFiles,
    } = loadActualRoutes();
    const { routes: specRoutes } = loadSpecRoutes();

    const missingInSpec = [...actualRoutes]
      .filter((route) => !specRoutes.has(route))
      .sort();
    const extraInSpec = [...specRoutes]
      .filter(
        (route) =>
          !actualRoutes.has(route) && !specOnlyContractFirstRoutes.has(route),
      )
      .sort();

    expect({
      unknownRouteFiles,
      missingInSpec,
      extraInSpec,
      excludedRoutes: [...excludedRoutes].sort(),
    }).toEqual({
      unknownRouteFiles: [],
      missingInSpec: [],
      extraInSpec: [],
      excludedRoutes: [...explicitOpenApiOperationCoverageExclusions].sort(),
    });
  });

  it("documents the installation-token permissions body schema with parity to the runtime", () => {
    const { spec } = loadSpecRoutes();
    const body = spec.paths["/api/agents/me/github/installation-tokens"].post.requestBody.content[
      "application/json"
    ].schema;

    expect(body.properties.owner).toEqual({ type: "string", minLength: 1 });
    expect(body.properties.repo).toEqual({ type: "string", minLength: 1 });
    expect(body.required).toEqual(["owner", "repo"]);

    const permissions = body.properties.permissions;
    // The permission key set is a constrained object, not a free-form record: a
    // typo'd name is rejected at the boundary rather than minted as a 502.
    expect(permissions.type).toBe("object");
    expect(permissions.additionalProperties).toBe(false);

    // Parity: the documented key set and per-key value enum match the runtime
    // schema exactly, so the published contract and the runtime cannot drift.
    const runtimeLevels = [...GITHUB_INSTALLATION_PERMISSION_LEVELS];
    expect(Object.keys(permissions.properties).sort()).toEqual(
      [...GITHUB_INSTALLATION_PERMISSION_NAMES].sort(),
    );
    for (const [name, value] of Object.entries(
      permissions.properties as Record<string, { enum?: unknown[] }>,
    )) {
      expect(value.enum, `permissions.${name} value enum`).toEqual(runtimeLevels);
    }
  });

  it("documents additive project access as board-only with a strict request", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/agents/{id}/project-access"];
    for (const operation of [path.get, path.post]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"].content["application/json"].schema.required).toEqual(["projectIds", "canManage"]);
    }
    expect(path.post.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["projectIds"],
      properties: { projectIds: { type: "array", items: { type: "string", format: "uuid" } } },
    });
    expect(path.post.responses["409"]).toBeDefined();
  });

  it("documents the authenticated personal primary-agent contract", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/companies/{companyId}/primary-agent/me"];
    for (const operation of [path.get, path.put]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"].content["application/json"].schema.required).toEqual([
        "companyId", "userId", "primaryAgentId", "initialized",
      ]);
    }
    expect(path.put.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false,
      required: ["primaryAgentId"],
      properties: { primaryAgentId: { type: "string", format: "uuid" } },
    });
    expect(path.put.responses["422"]).toBeDefined();
  });

  it("documents Muse operator management separately from receiver credentials", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/agents/{agentId}/muse-binding";
    const operations = [
      ["get", "/api/companies/{companyId}/muse-invitations"],
      ["post", "/api/companies/{companyId}/muse-invitations"],
      ["get", base], ["post", base], ["post", `${base}/verify`],
      ["post", `${base}/revoke`], ["post", `${base}/attest-stop`],
      ["post", `${base}/attest-detector-cleanup`],
      ["get", `${base}/qualification`], ["post", `${base}/qualification`], ["delete", `${base}/qualification`],
    ];
    for (const [method, routePath] of operations) {
      const operation = spec.paths[routePath][method];
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["403"]).toBeDefined();
    }
    expect(spec.paths[base].post.responses["201"]).toBeDefined();
    expect(spec.paths[base].post.responses["201"].content["application/json"].schema.properties.assetVersion.enum).toEqual([MUSE_ASSET_VERSION]);
    expect(spec.paths[`${base}/revoke`].post.responses["204"]).toBeDefined();
    expect(spec.paths[`${base}/qualification`].delete.responses["204"]).toBeDefined();
    expect(spec.paths[`${base}/qualification`].get.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "bindingId", in: "query", required: true }),
      expect.objectContaining({ name: "qualificationId", in: "query", required: true }),
    ]));
    for (const route of MUSE_PUBLIC_ROUTES) expect(spec.paths[route.path]).toBeUndefined();
  });

  it("documents operator Dot invitations and current pairing and event-test fields", () => {
    const { spec } = loadSpecRoutes();
    const invitations = spec.paths["/api/companies/{companyId}/dot-invitations"];
    for (const operation of [invitations.get, invitations.post]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.responses["200"]).toBeDefined();
    }
    expect(invitations.post.requestBody.content["application/json"].schema.additionalProperties).toBe(false);
    const base = "/api/companies/{companyId}/agents/{agentId}/dot-binding";
    expect(spec.paths[base].post.requestBody.content["application/json"].schema.properties.replaceBindingId).toMatchObject({ type: "string", format: "uuid" });
    expect(spec.paths[base + "/event-test"].post.requestBody.content["application/json"].schema.properties.bindingId).toMatchObject({ type: "string", format: "uuid" });
  });

  it("documents project environment compatibility and creation selection", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/project-environments"].get;
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    expect(operation.responses["403"]).toBeDefined();
    expect(operation.responses["200"].content["application/json"].schema.properties).toHaveProperty("defaultEnvironmentId");
    const creation = spec.paths["/api/companies/{companyId}/projects"].post;
    expect(creation.requestBody.content["application/json"].schema.properties.environmentId).toMatchObject({ type: "string", format: "uuid" });
    expect(creation.requestBody.content["application/json"].schema.properties.expectedStorageProviderPluginId).toMatchObject({ type: "string", nullable: true });
  });

  it("documents board-only repository discovery and selection", () => {
    const { spec } = loadSpecRoutes();
    const discovery = spec.paths["/api/companies/{companyId}/project-repositories"].get;
    const replacement = spec.paths["/api/projects/{id}/repositories"].put;
    for (const operation of [discovery, replacement]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(replacement.requestBody.content["application/json"].schema.required).toContain("repositoryIds");
    expect(replacement.responses["422"]).toBeDefined();
  });

  it("documents delegated GitHub setup with human identity confirmation and compatible owner-aware registration", () => {
    const { spec } = loadSpecRoutes();
    for (const [suffix, method] of [["draft", "put"], ["setup", "post"], ["identity/start", "post"], ["identity/confirm", "post"]]) {
      const operation = spec.paths[`/api/chat-endpoints/{endpointId}/github/${suffix}`][method];
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: suffix === "identity/confirm" ? "board" : "board_or_agent" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, ...(suffix === "identity/confirm" ? [] : [{ AgentBearerAuth: [] }])]);
    }
    const registration = spec.paths["/api/chat-endpoints/{endpointId}/github/registration"].post;
    const input = registration.requestBody.content["application/json"].schema;
    expect(input.properties.ownerType.enum).toEqual(["personal", "organization"]);
    expect(input.required).not.toContain("ownerType");
    const response = registration.responses["200"].content["application/json"].schema;
    expect(response.oneOf ?? response.anyOf).toHaveLength(2);
    const appImport = spec.paths["/api/chat-endpoints/{endpointId}/github/app"].post;
    expect(appImport.description).toContain("Only a human session");
    const appImportResponse = appImport.responses["200"].content["application/json"].schema;
    expect(appImportResponse.oneOf ?? appImportResponse.anyOf).toHaveLength(2);
  });

  it("documents GitHub recovery, draft receipts, paged repositories and old review lookups", () => {
    const { spec } = loadSpecRoutes();
    const root = "/api/chat-endpoints/{endpointId}/github/";
    const setup = spec.paths[root + "setup"].post.responses["200"].content["application/json"].schema;
    expect(setup.properties.restartableRegistrationId.format).toBe("uuid");
    const restart = spec.paths[root + "registration/restart"].post;
    expect(restart["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    const restartInput = restart.requestBody.content["application/json"].schema;
    expect(restartInput.required).toEqual(expect.arrayContaining(["registrationId", "appNotCreated"]));
    expect(restartInput.properties.appNotCreated.enum ?? [restartInput.properties.appNotCreated.const]).toEqual([true]);
    const receipt = spec.paths[root + "draft"].put.responses["200"].content["application/json"].schema;
    expect(receipt.required).toEqual(["saved"]);
    expect(receipt.properties).not.toHaveProperty("state");
    const appInput = spec.paths[root + "app"].post.requestBody.content["application/json"].schema;
    const app = (appInput.oneOf ?? appInput.anyOf).find((variant: { properties?: { appId?: unknown } }) => variant.properties?.appId);
    expect(app.properties.clientId).toBeDefined();
    expect(app.properties.clientSecret).toBeDefined();
    expect(app.required).not.toContain("clientId");
    const page = spec.paths[root + "repositories"].get;
    expect(page.parameters.map((param: { name: string }) => param.name)).toEqual(expect.arrayContaining(["endpointId", "offset", "limit", "search"]));
    expect(page.responses["200"].content["application/json"].schema.properties).toHaveProperty("totalCount");
    expect(spec.paths[root + "repositories/access"].put["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    const review = spec.paths[root + "reviews/{reviewId}"].get;
    expect(review.parameters.map((param: { name: string }) => param.name)).toEqual(["endpointId", "reviewId"]);
    expect(review.responses["404"]).toBeDefined();
  });

  it("documents auth and reviewed response-code invariants", () => {
    const { spec } = loadSpecRoutes();

    expect(spec.paths["/api/openapi.json"].get.security).toEqual([
      { BoardSessionAuth: [] },
      { BoardApiKeyAuth: [] },
      { AgentBearerAuth: [] },
    ]);
    expect(spec.paths["/api/openapi.json"].get["x-paperclip-authorization"]).toEqual({
      actor: "board_or_agent",
    });
    expect(
      spec.paths["/runtime-tools/github/credentials"].post.security,
    ).toEqual([{ RuntimeToolsBearerAuth: [] }]);
    expect(spec.paths["/api/plugins/install"].post.security).toEqual([
      { BoardSessionAuth: [] },
      { BoardApiKeyAuth: [] },
    ]);
    expect(
      spec.paths["/api/plugins/install"].post["x-paperclip-authorization"],
    ).toEqual({
      actor: "board",
      instanceAdmin: true,
    });
    expect(
      spec.paths["/api/execution-workspaces/{id}/reconcile-branch"].post
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(
      spec.paths["/api/execution-workspaces/{id}/reconcile-branch"].post[
        "x-paperclip-authorization"
      ],
    ).toEqual({
      actor: "board",
    });
    expect(
      spec.paths["/api/companies/{companyId}/cost-events"].post.responses[
        "201"
      ],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/{companyId}/cost-events"].post.responses[
        "403"
      ],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/{companyId}/managed-agent-profiles"].post
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(
      spec.paths["/api/companies/{companyId}/remote-agent-profiles"].get
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    const remoteAgentProfileBody =
      spec.paths["/api/companies/{companyId}/remote-agent-profiles"].post
        .requestBody.content["application/json"].schema;
    expect(remoteAgentProfileBody.properties.service).toMatchObject({
      type: "string",
      enum: ["aws_bedrock_agentcore_harness"],
    });
    expect(
      remoteAgentProfileBody.properties.credentialSecretId,
    ).toBeUndefined();
    expect(
      spec.paths["/api/instance/database-backups"].post.responses["201"],
    ).toBeDefined();
    expect(
      spec.paths["/api/invites/{token}/accept"].post.responses["202"],
    ).toBeDefined();
    expect(
      spec.paths["/api/board-api-keys"].post.responses["201"],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/import"].post.responses["202"],
    ).toBeDefined();
    expect(
      spec.paths["/api/routines/{id}/run"].post.responses["422"],
    ).toBeDefined();
  });

  it("documents the company stuck-external-object read with company-access (not board-only) auth", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/external-objects/stuck"].get;

    expect(operation, "GET /api/companies/{companyId}/external-objects/stuck is registered").toBeDefined();
    expect(
      operation.parameters.some((p: { name: string; in: string }) => p.name === "companyId" && p.in === "path"),
    ).toBe(true);
    // The handler calls assertCompanyAccess (not assertBoard), so the document must
    // publish the company-access actor (board_or_agent, AgentBearerAuth offered)
    // rather than board-only metadata.
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    expect(operation.security.some((req: Record<string, unknown>) => "AgentBearerAuth" in req)).toBe(true);
    expect(operation.responses["200"]).toBeDefined();
    expect(operation.responses["401"]).toBeDefined();
    expect(operation.responses["403"]).toBeDefined();
  });

  it("publishes the Claude browser-code grammar and strict setup-token response shapes", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/setup-token-login-sessions";

    // The submitted browser code carries the bounded printable-ASCII grammar.
    const codeBody =
      spec.paths[`${base}/{sessionId}/code`].post.requestBody.content[
        "application/json"
      ].schema;
    const browserCode = codeBody.properties.browserCode;
    expect(browserCode.minLength).toBe(1);
    expect(browserCode.maxLength).toBe(512);
    expect(typeof browserCode.pattern).toBe("string");
    expect(browserCode.pattern.length).toBeGreaterThan(0);

    // Every Claude request object forbids an unknown property.
    const startBody =
      spec.paths[base].post.requestBody.content["application/json"].schema;
    expect(startBody.additionalProperties).toBe(false);
    expect(codeBody.additionalProperties).toBe(false);

    // The four contract-first routes carry typed strict response schemas.
    const responseSchemas: Record<string, Record<string, unknown>> = {
      start:
        spec.paths[base].post.responses["201"].content["application/json"]
          .schema,
      status:
        spec.paths[`${base}/{sessionId}`].get.responses["200"].content[
          "application/json"
        ].schema,
      prompt:
        spec.paths[`${base}/{sessionId}/prompt`].get.responses["200"].content[
          "application/json"
        ].schema,
      code: spec.paths[`${base}/{sessionId}/code`].post.responses["200"]
        .content["application/json"].schema,
    };
    const forbiddenProperties = ["token", "accountId", "leaseId"];
    for (const [name, schema] of Object.entries(responseSchemas)) {
      expect(schema.type, `${name} response is a typed object`).toBe("object");
      expect(schema.additionalProperties, `${name} response is strict`).toBe(
        false,
      );
      const properties = (schema.properties ?? {}) as Record<string, unknown>;
      expect(
        Object.keys(properties).length,
        `${name} response lists properties`,
      ).toBeGreaterThan(0);
      for (const forbidden of forbiddenProperties) {
        expect(
          properties[forbidden],
          `${name} response hides ${forbidden}`,
        ).toBeUndefined();
      }
      // No property name looks like a raw prompt secret or a token.
      for (const property of Object.keys(properties)) {
        expect(
          /token|secret|accountId|leaseId/i.test(property),
          `${name}.${property} is not secret-adjacent`,
        ).toBe(false);
      }
    }

    // The status and code routes share the public response; it hides the prompt.
    expect(responseSchemas.status.properties).toEqual(
      responseSchemas.code.properties,
    );
    expect(
      (responseSchemas.status.properties as Record<string, unknown>).prompt,
    ).toBeUndefined();
    // The owner start response adds the panel mode and the one-time prompt.
    expect(
      (responseSchemas.start.properties as Record<string, unknown>).panelMode,
    ).toBeDefined();
    expect(
      (responseSchemas.start.properties as Record<string, unknown>).prompt,
    ).toBeDefined();
    const activeSchema = spec.paths[`${base}/active`].get.responses["200"].content["application/json"].schema;
    expect(activeSchema.properties.agentId).toMatchObject({ type: "string", format: "uuid" });
    expect(activeSchema.required ?? []).not.toContain("agentId");
    expect((responseSchemas.status.properties as Record<string, unknown>).agentId).toBeUndefined();
    // The prompt route returns the authorization URL and the optional transport
    // advisory. The advisory is present on a non-confidential transport, so the
    // client can show a non-blocking disclaimer.
    expect(
      Object.keys(responseSchemas.prompt.properties as Record<string, unknown>),
    ).toEqual(["authorizationUrl", "transportAdvisory"]);
  });

  it("documents the 404 non-member gate on the Claude setup-token cancel route", () => {
    const { spec } = loadSpecRoutes();
    const cancel =
      spec.paths[
        "/api/companies/{companyId}/setup-token-login-sessions/{sessionId}/cancel"
      ].post;
    // The 404 is reachable at run time. The company-access gate returns a fixed
    // 404 for a non-member before the cancel logic runs, so the spec declares
    // it. The idempotent cancel still returns 200 for an owner-scoped missing,
    // terminal, or foreign session id.
    const codes = Object.keys(cancel.responses).sort();
    expect(codes).toEqual(["200", "401", "403", "404"]);
  });

  it("imports no route-handler module (the heartbeat.ts cyclic-import guard)", () => {
    // SUP-16560. `openapi.ts` is reached from
    // services/native-runtime/runner-api-catalog.ts, and the route handlers
    // import services/heartbeat.ts, so a route-handler import here closes the
    // cycle heartbeat.ts -> native-runtime -> runner-api-catalog -> openapi.ts
    // -> route -> heartbeat.ts. Request schemas live in `*-schemas.ts` modules
    // so this file can publish the contract without importing a handler.
    const source = fs.readFileSync(path.join(ROUTES_DIR, "openapi.ts"), "utf8");
    const relativeImports = [...source.matchAll(/from\s+["']\.\/([^"']+)["']/g)].map(
      (match) => match[1].replace(/\.js$/, ".ts"),
    );
    const routeRegistrations = /\brouter\.(get|post|put|patch|delete|use)\(/;
    const handlerImports = relativeImports.filter((specifier) => {
      const target = path.join(ROUTES_DIR, specifier);
      return fs.existsSync(target) && routeRegistrations.test(fs.readFileSync(target, "utf8"));
    });
    expect(handlerImports, "openapi.ts must not import a route-handler module").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// OpenAPI auth-actor parity (SUP-14798)
//
// The published OpenAPI document is the channel agents are told to use for
// schema discovery, so it must agree with what each handler enforces. A route
// whose handler calls assertBoard / assertBoardOrgAccess / assertInstanceAdmin
// must publish actor `board` (never `board_or_agent`) and must not offer
// AgentBearerAuth. The expected actor is derived from the handler's assert*
// helper rather than from openapi.ts's hand-maintained allowlist, so a
// board-only route added without an allowlist entry fails below.
// ---------------------------------------------------------------------------

const AGENT_BEARER = "AgentBearerAuth";
// The two board-only schemes. A route that additionally offers AgentBearerAuth is
// agent-callable and must NOT be used for a board/instance-admin route.
const BOARD_SECURITY = [
  { BoardSessionAuth: [] },
  { BoardApiKeyAuth: [] },
];

// The 54 board-only routes named by SUP-14798 (handler calls assertBoard /
// assertBoardOrgAccess). Kept as an explicit, named closure so the set is
// auditable ("closed, not sampled").
const ISSUE_BOARD_ROUTES = [
  "POST /api/companies/{companyId}/activity",
  "GET /api/adapters",
  "GET /api/adapters/{type}",
  "GET /api/adapters/{type}/config-schema",
  "GET /api/adapters/{type}/ui-parser.js",
  "DELETE /api/agents/{id}",
  "DELETE /api/agents/{id}/keys/{keyId}",
  "GET /api/agents/{id}/keys",
  "GET /api/agents/{id}/runtime-state",
  "GET /api/agents/{id}/task-sessions",
  "POST /api/agents/{id}/approve",
  "POST /api/agents/{id}/claude-login",
  "POST /api/agents/{id}/clear-error",
  "POST /api/agents/{id}/keys",
  "POST /api/agents/{id}/pause",
  "POST /api/agents/{id}/runtime-state/reset-session",
  "POST /api/agents/{id}/terminate",
  "POST /api/heartbeat-runs/{runId}/cancel",
  "POST /api/approvals/{id}/approve",
  "POST /api/approvals/{id}/reject",
  "POST /api/approvals/{id}/request-revision",
  "GET /api/companies/{companyId}/attention",
  "GET /api/companies/by-prefix/{companyPrefix}/chats/{agentRef}/bootstrap",
  "GET /api/companies/{companyId}/costs/quota-windows",
  "PATCH /api/agents/{agentId}/budgets",
  "PATCH /api/companies/{companyId}/budgets",
  "POST /api/companies/{companyId}/budget-incidents/{incidentId}/resolve",
  "POST /api/companies/{companyId}/budgets/policies",
  "POST /api/companies/{companyId}/finance-events",
  "GET /api/companies/{companyId}/decision-training",
  "GET /api/companies/{companyId}/decision-training/export.jsonl",
  "GET /api/decision-training/{id}",
  "GET /api/companies/{companyId}/decisions",
  "GET /api/issues/{id}/tree-control/state",
  "GET /api/issues/{id}/tree-holds",
  "GET /api/issues/{id}/tree-holds/{holdId}",
  "POST /api/issues/{id}/tree-control/preview",
  "POST /api/issues/{id}/tree-holds",
  "POST /api/issues/{id}/tree-holds/{holdId}/release",
  "POST /api/issues/{id}/interactions",
  "POST /api/issues/{id}/interactions/{interactionId}/cancel",
  "POST /api/issues/{id}/recovery-actions/resolve",
  "POST /api/issues/{id}/scheduled-retry/retry-now",
  "POST /api/issues/{id}/stalled-review-decision",
  "DELETE /api/secrets/{id}",
  "GET /api/companies/{companyId}/secret-proposals",
  "GET /api/companies/{companyId}/secret-providers",
  "GET /api/companies/{companyId}/secrets",
  "PATCH /api/secrets/{id}",
  "POST /api/companies/{companyId}/secret-proposals/{id}/reject",
  "POST /api/secrets/{id}/rotate",
  // Upstream moved GET/PUT /tool-connections/{id}/installs, GET /tool-gateway/audit and
  // GET /tool-gateway/runtime-slots behind connection-management guards (no assertBoard);
  // they publish board_or_agent, so they left this closure (was 54).
];

// The 7 instance-admin routes named by SUP-14798 (handler calls assertInstanceAdmin).
const ISSUE_INSTANCE_ADMIN_ROUTES = [
  "POST /api/invites/{inviteId}/revoke",
  "DELETE /api/adapters/{type}",
  "PATCH /api/adapters/{type}",
  "PATCH /api/adapters/{type}/override",
  "POST /api/adapters/install",
  "POST /api/adapters/{type}/reinstall",
  "POST /api/adapters/{type}/reload",
];

// 10 additional board-only routes the regression guard + reviewer live-probe
// surfaced while writing the 54 above: same defect (assertBoard handler,
// published agent-callable), all in companies.ts. The two bare-constant import
// routes were only catchable once the scanner resolved unquoted path constants.
// Closed alongside the ticket's routes so the guard stays green.
const DISCOVERED_BOARD_ROUTES = [
  "GET /api/companies/{companyId}/feedback-traces",
  "POST /api/companies/import",
  "POST /api/companies/import/preview",
  "POST /api/companies/import/transfers",
  "POST /api/companies/{companyId}/archive",
  "DELETE /api/companies/{companyId}",
  "PUT /api/companies/import/transfers/{transferId}/parts/{partIndex}",
  "GET /api/companies/import/transfers/{transferId}",
  "POST /api/companies/import/transfers/{transferId}/preview",
  "POST /api/companies/import/transfers/{transferId}/apply",
];

// SUP-16341: 38 board-reject-guard routes the extended detector surfaced as
// mis-published (agent-callable in the spec) across access/agents/built-in-
// agents/decision-training/environments/issues/folders/inbox-agent-policy/
// inbox-dismissals. Kept as a separate array (mirrors the
// BOARD_ONLY_OPERATIONS block in openapi.ts) so the per-route parity
// assertions below cover them alongside the regression-guard sweep. The
// summary-slot /generate route was already corrected by SUP-16339 and is not
// duplicated here.
const SUP16341_BOARD_ROUTES = [
  "POST /api/cli-auth/challenges/{id}/approve",
  "POST /api/cli-auth/revoke-current",
  "PATCH /api/agents/{id}/instructions-path",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/enable",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/disable",
  "POST /api/companies/{companyId}/built-in-agents/{key}/routines/{routineKey}/run",
  "POST /api/companies/{companyId}/decision-training",
  "POST /api/companies/{companyId}/decision-training/preview",
  "PATCH /api/decision-training/{id}",
  "DELETE /api/decision-training/{id}",
  "GET /api/environments/{environmentId}/custom-image-template",
  "DELETE /api/environments/{environmentId}/custom-image-template",
  "POST /api/environments/{environmentId}/custom-image-setup-sessions",
  "POST /api/environments/{environmentId}/custom-image-template/relink",
  "POST /api/environments/{environmentId}/custom-image-template/rollback",
  "GET /api/environments/{id}/delete-blast-radius",
  "GET /api/environments/{id}/secret-refs",
  "POST /api/environments/{id}/probe",
  "POST /api/companies/{companyId}/environments/probe-config",
  "GET /api/environment-custom-image-setup-sessions/{sessionId}",
  "POST /api/environment-custom-image-setup-sessions/{sessionId}/cancel",
  "POST /api/environment-custom-image-setup-sessions/{sessionId}/finish",
  "POST /api/environment-custom-image-setup-sessions/{sessionId}/terminal-session-token",
  "DELETE /api/issues/{id}/read",
  "POST /api/issues/{id}/read",
  "GET /api/issues/{id}/feedback-votes",
  "GET /api/issues/{id}/feedback-traces",
  "GET /api/feedback-traces/{traceId}",
  "GET /api/feedback-traces/{traceId}/bundle",
  "POST /api/issues/{id}/admin/force-release",
  "POST /api/issues/{id}/documents/{key}/lock",
  "POST /api/issues/{id}/documents/{key}/unlock",
  "POST /api/companies/{companyId}/inbox-dismissals",
  "GET /api/companies/{companyId}/inbox-dismissals",
  "DELETE /api/companies/{companyId}/inbox-dismissals/{itemKey}",
  "GET /api/companies/{companyId}/users/me/inbox-agent-policy",
  "PUT /api/companies/{companyId}/users/me/inbox-agent-policy",
  "POST /api/companies/{companyId}/folders/ensure-my",
];

const BOARD_ROUTES = [...ISSUE_BOARD_ROUTES, ...DISCOVERED_BOARD_ROUTES, ...SUP16341_BOARD_ROUTES];
const INSTANCE_ADMIN_ROUTES = ISSUE_INSTANCE_ADMIN_ROUTES;

// A route registration line: `router.<method>(` (path may be on this line or the
// next, for multi-line registrations).
const ROUTE_BOUNDARY = /^\s{0,2}router\.(get|post|put|patch|delete|all)\(/;
const FIRST_QUOTED_TOKEN = /(["'`])(.+?)\1/;
// A `router.<method>(IDENT, …)` registration whose path is an unquoted constant.
// The quoted-token scan cannot see these, so they must be resolved explicitly or
// surfaced — never silently skipped (AC #2/#3: "fail loudly, never silently skip").
// An optional `+ "/suffix"` (upstream's `router.post(oauthPath + "/token", …)`) is
// captured in group 4 and appended to the resolved constant.
const BARE_PATH_ARG = /router\.(get|post|put|patch|delete|all)\(\s*([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\+\s*(["'`])([^"'`]+)\3)?/;
// Known unquoted path constants. Values come from the shared/route modules so the
// map can never drift from what the handler actually mounts.
const BARE_PATH_CONSTANTS: Record<string, string> = {
  COMPANY_IMPORT_ROUTE_PATH: COMPANY_IMPORT_ROUTE_PATH,
  COMPANY_IMPORT_TRANSFERS_ROUTE_PATH: COMPANY_IMPORT_TRANSFERS_ROUTE_PATH,
  // The values here are mount-relative. This constant is absolute and its
  // registration strips the prefix inline
  // (`router.get(OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH.replace(/^\/api/, ""))`),
  // so mirror that strip rather than hardcoding the stripped literal.
  OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH:
    OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH.replace(/^\/api/, ""),
  // Upstream #14846: the public MCP ingress (OAuth bearer, mounted outside /api).
  PUBLIC_MCP_PATH: PUBLIC_MCP_PATH,
};

// Upstream's Dot runner routes (#15402), Grok bot and Muse routes, and the
// parameterised public MCP ingress (#15414) register through route-local
// variables, so resolve those per file: dot-runner.ts, grok-bot.ts, muse.ts and
// muse-qualification.ts read each local's literal from their source, as
// upstream's coverage collector does; public-mcp.ts resolves the public ingress
// instance (the Dot instance mounts the same handlers under DOT_RUNNER_MCP_PATH).
const LITERAL_ROUTE_LOCALS: Record<string, readonly string[]> = {
  "dot-runner.ts": ["path", "invitePath"],
  "grok-bot.ts": ["path"],
  "muse.ts": ["path", "invite"],
  "muse-qualification.ts": ["path"],
};
function routeLocalPathConstant(file: string, name: string): string | undefined {
  if (LITERAL_ROUTE_LOCALS[file]?.includes(name)) {
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");
    return new RegExp(`(?:const\\s+|,\\s*)${name}\\s*=\\s*"([^"]+)"`).exec(source)?.[1];
  }
  if (file === "public-mcp.ts" && name === "endpoint") return PUBLIC_MCP_PATH;
  if (file === "public-mcp.ts" && name === "oauthPath") return "/mcp/oauth";
  return undefined;
}

function bareRoutePath(file: string, bare: RegExpMatchArray): string | undefined {
  const base = routeLocalPathConstant(file, bare[2]) ?? BARE_PATH_CONSTANTS[bare[2]];
  return base === undefined ? undefined : base + (bare[4] ?? "");
}

// Strip `if (req.actor.type !== "agent") { ... }` blocks: an assertBoard inside
// such a guard only applies to board actors (agents are allowed through), so it
// does not make the route board-only.
//
// Both spellings of the guarded body must be stripped. The braced form is the
// fork's original; upstream's `POST /api/issues/{id}/runner-goal/actions`
// (#13239) writes the brace-less single-statement form
// `if (req.actor.type !== "agent") assertBoard(req);`, which the braced-only
// pattern missed — the regression guard below then reported that route as a
// board-only handler published as "board_or_agent", which is a false positive:
// the handler does admit agents. Recognising the spelling keeps SUP-14798's
// rule intact rather than allowlisting the route past it. The brace-less arm
// consumes exactly one statement (to end of line), so it cannot swallow a real
// unguarded assertion on a later line.
const AGENT_ALLOW_GUARD =
  /if\s*\(\s*req\.actor\.type\s*!==\s*["'`]agent["'`]\s*\)\s*(?:\{[\s\S]*?\n\s*\}|[^\n{][^\n]*)/g;
// Upstream's agent create route (`POST /api/companies/{companyId}/agents`) asserts a
// board actor only inside `if (req.body.setupId) { … }`; agents with create
// permission still reach the handler. A braced block guarded by a request-body
// field is conditional the same way, so it does not make the route board-only.
const REQUEST_FIELD_GUARD = /if\s*\(\s*req\.body\.[A-Za-z_$][\w$]*\s*\)\s*\{[\s\S]*?\n\s*\}/g;
const IA_ASSERT = /assertInstanceAdmin\s*\(/;
const BOARD_ASSERT = /assertBoard\s*\(|assertBoardOrgAccess\s*\(/;
const BOARD_LIFECYCLE_ASSERT = /assertCompanyLifecycleAccess\s*\(/;

type AuthBlock = { file: string; text: string };

function leadingSpaces(line: string): number {
  const m = line.match(/^\s*/);
  return m ? m[0].length : 0;
}

// Resolve the OpenAPI route for a registration that may span a few lines. The
// path literal may sit on the registration line itself or on one of the next
// two lines (multi-line registrations such as `router.post(\n "…", …)`).
function resolveAuthRoute(file: string, prefix: string, candidateLines: string[]): string | null {
  // Unquoted path constant (`router.post(COMPANY_IMPORT_ROUTE_PATH, …)`): the
  // quoted-token scan misses these, so resolve against the known map first.
  const bare = candidateLines[0]?.match(BARE_PATH_ARG);
  const bareRaw = bare ? bareRoutePath(file, bare) : undefined;
  if (bare && bareRaw !== undefined) {
    return `${bare[1].toUpperCase()} ${normalizeExpressPath(resolveMountedPath(file, prefix, bareRaw))}`;
  }
  for (const line of candidateLines) {
    if (!line) continue;
    const m = line.match(FIRST_QUOTED_TOKEN);
    if (!m) continue;
    const raw = m[2];
    if (!(raw.startsWith("/") || raw.includes("${"))) continue;
    const normalized = normalizeExpressPath(resolveMountedPath(file, prefix, raw));
    const method = candidateLines[0]?.match(ROUTE_BOUNDARY)?.[1]?.toUpperCase();
    if (!method) return null;
    return `${method} ${normalized}`;
  }
  return null;
}

// Walk every route file and map each registration to the source text of its
// handler. Each block is bounded by the handler's closing `);`/`});`, so helper
// functions defined between routes do not bleed into a route's block.
function buildAuthRouteBlocks(): { byRoute: Map<string, AuthBlock>; unresolvedBareConstants: string[] } {
  const byRoute = new Map<string, AuthBlock>();
  const unresolvedBareConstants: string[] = [];
  const files = fs.readdirSync(ROUTES_DIR).filter((entry) => entry.endsWith(".ts"));

  for (const file of files) {
    const prefix = apiPrefixes[file];
    if (!prefix) continue;
    const lines = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8").split("\n");

    const boundaries = lines
      .map((line, idx) => (ROUTE_BOUNDARY.test(line) ? idx : -1))
      .filter((idx) => idx !== -1);

    boundaries.forEach((startIdx) => {
      const routeIndent = leadingSpaces(lines[startIdx]);
      let endIdx = startIdx + 1;
      while (endIdx < lines.length) {
        if (ROUTE_BOUNDARY.test(lines[endIdx])) break;
        const trimmed = lines[endIdx].trimEnd();
        if (leadingSpaces(lines[endIdx]) <= routeIndent && /\)\;|}\);/.test(trimmed)) break;
        endIdx += 1;
      }
      const bare = lines[startIdx].match(BARE_PATH_ARG);
      const route = resolveAuthRoute(file, prefix, [
        lines[startIdx],
        lines[startIdx + 1],
        lines[startIdx + 2],
      ]);
      const text = lines.slice(startIdx, endIdx).join("\n");
      if (route && !byRoute.has(route)) {
        byRoute.set(route, { file, text });
      } else if (bare && bareRoutePath(file, bare) === undefined) {
        // A registration whose path is an unquoted constant we do not know. Skip
        // it silently and the guard cannot see a board-only handler behind it, so
        // surface it instead.
        unresolvedBareConstants.push(
          `${file} (line ${startIdx + 1}): router.${bare[1]}(${bare[2]}, …) — path constant not in BARE_PATH_CONSTANTS`,
        );
      }
    });
  }

  return { byRoute, unresolvedBareConstants };
}

// ── req.actor.type !== "board" reject-guard detection (SUP-16341) ──────────
//
// The SUP-14798 detector above only recognises the canonical
// assertBoard / assertBoardOrgAccess / assertInstanceAdmin helpers. A
// board-only route can instead reject non-board actors with
// `if (req.actor.type !== "board") { 403 }` — inline in the handler, or inside
// a same-file helper the handler calls (e.g. requireBoardUser in
// inbox-dismissals.ts). Neither is a base assert call, so the earlier detector
// returned null and the route published as board_or_agent + AgentBearerAuth.
//
// A *hard* board reject is one the route takes on every agent request: the
// `req.actor.type !== "board"` check sits at the top level of an `if`
// condition — as the whole clause or OR-ed onto it — and its then-branch halts
// the request (throw / 4xx response / return). A check AND-ed behind another
// condition (`x === "me" && req.actor.type !== "board"`) is a per-request
// filter, not a route-level guard, and `!== "board" && !== "agent"` lets
// agents through — so neither is a hard reject.

const BOARD_REJECT_NEEDLE = /req\.actor\.type\s*!==\s*["'`]board["'`]/g;

// Index of the paren that closes the paren opened at openIdx, or -1.
function matchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Index of the brace that closes the brace opened at openIdx, or -1.
function matchingBrace(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Paren depth at (not including) position pos.
function parenDepthUpTo(s: string, pos: number): number {
  let depth = 0;
  for (let i = 0; i < pos && i < s.length; i++) {
    if (s[i] === "(") depth += 1;
    else if (s[i] === ")") depth -= 1;
  }
  return depth;
}

// The `||`/`&&` that connects the current top-level clause to the one before it,
// scanning `s[0..pos)` at paren depth 0; null when the clause is the first.
function lastTopLevelOperatorBefore(s: string, pos: number): "||" | "&&" | null {
  let depth = 0;
  let lastOp: "||" | "&&" | null = null;
  for (let i = 0; i < pos; i++) {
    if (s[i] === "(") depth += 1;
    else if (s[i] === ")") depth -= 1;
    else if (depth === 0) {
      if (s.startsWith("||", i)) {
        lastOp = "||";
        i += 1;
      } else if (s.startsWith("&&", i)) {
        lastOp = "&&";
        i += 1;
      }
    }
  }
  return lastOp;
}

// True when `cond` has a top-level clause that is exactly
// `req.actor.type !== "board"` OR-ed in (or the sole clause). Such a clause is
// true for every agent, so the enclosing `if` rejects agents on every request.
function conditionIsHardBoardReject(cond: string): boolean {
  for (const m of cond.matchAll(BOARD_REJECT_NEEDLE)) {
    const pos = m.index ?? 0;
    if (parenDepthUpTo(cond, pos) !== 0) continue;
    const op = lastTopLevelOperatorBefore(cond, pos);
    if (op === null || op === "||") return true;
  }
  return false;
}

// The then-branch of `if (…)` at ifIndex: does it reject the request
// unconditionally? A genuine board reject sends a 4xx or throws directly. A bare
// `return` is not counted: from a helper it is a no-op that lets agents through
// (e.g. `assertBoardCanAssignTasks` skips the board-only task check for agents),
// and nested control flow means the reject is conditional, not a route-level
// guard.
function thenBranchHalts(text: string, ifIndex: number): boolean {
  const openParen = text.indexOf("(", ifIndex);
  if (openParen === -1) return false;
  const closeParen = matchingParen(text, openParen);
  if (closeParen === -1) return false;
  let i = closeParen + 1;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (i >= text.length) return false;
  let body: string;
  if (text[i] === "{") {
    const closeBrace = matchingBrace(text, i);
    body = closeBrace === -1 ? text.slice(i) : text.slice(i, closeBrace);
  } else {
    let depth = 0;
    let j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "{" || c === "(" || c === "[") depth += 1;
      else if (c === "}" || c === ")" || c === "]") depth = Math.max(0, depth - 1);
      else if ((c === ";" || c === "\n") && depth === 0) break;
    }
    body = text.slice(i, j);
  }
  const halts = /\bthrow\b/.test(body) || /res\s*\.status\s*\(\s*4/.test(body);
  const noNestedControlFlow = !/\b(?:if|for|while|switch)\s*\(/.test(body);
  return halts && noNestedControlFlow;
}

// Brace depth at (not including) position pos in s.
function braceDepthUpTo(s: string, pos: number): number {
  let depth = 0;
  for (let i = 0; i < pos && i < s.length; i++) {
    if (s[i] === "{") depth += 1;
    else if (s[i] === "}") depth -= 1;
  }
  return depth;
}

// True when, within `block`, an `if` sitting at brace depth `depth` (starting the
// scan at fromIdx) is a hard board reject: a top-level clause that rejects board
// and a then-branch that halts unconditionally. Only the top-level depth matches,
// so a board-reject nested inside a sub-branch (`if (param === "me") { if
// (req.actor.type !== "board") … }`) is a per-request filter, not a route-level
// guard, and is ignored.
function hardBoardRejectAtDepth(block: string, depth: number, fromIdx: number): boolean {
  for (const m of block.matchAll(/\bif\s*\(/g)) {
    const ifPos = m.index!;
    if (ifPos < fromIdx) continue;
    if (braceDepthUpTo(block, ifPos) !== depth) continue;
    const open = ifPos + m[0].length - 1;
    const close = matchingParen(block, open);
    if (close === -1) continue;
    const cond = block.slice(open + 1, close);
    if (conditionIsHardBoardReject(cond) && thenBranchHalts(block, ifPos)) return true;
  }
  return false;
}

// Same-file `function NAME(` / `async function NAME(` bodies, memoized. First
// definition wins; names are unique per file in the route modules.
const fileFunctionBodies = new Map<string, Map<string, string>>();
function extractFunctionBodies(source: string): Map<string, string> {
  const bodies = new Map<string, string>();
  const declRe = /\b(?:async\s+function|function)\s+([A-Za-z_$][\w$]*)\s*\(/g;
  for (const m of source.matchAll(declRe)) {
    const name = m[1];
    if (bodies.has(name)) continue;
    const openParen = m.index! + m[0].length - 1;
    const closeParen = matchingParen(source, openParen);
    if (closeParen === -1) continue;
    let i = closeParen + 1;
    while (i < source.length && !/[{;]/.test(source[i])) i += 1;
    if (i >= source.length || source[i] !== "{") continue;
    const closeBrace = matchingBrace(source, i);
    if (closeBrace === -1) continue;
    bodies.set(name, source.slice(i, closeBrace + 1));
  }
  return bodies;
}
function functionBodies(file: string): Map<string, string> {
  let cached = fileFunctionBodies.get(file);
  if (!cached) {
    cached = extractFunctionBodies(fs.readFileSync(path.join(ROUTES_DIR, file), "utf8"));
    fileFunctionBodies.set(file, cached);
  }
  return cached;
}

// A "board-guard" helper rejects board at the top level of its own body (depth 1):
// `requireBoardUser`, `requireHumanUser`, `assertCanControlBuiltInRoutine`, …
function isBoardGuardHelper(helperBody: string): boolean {
  return hardBoardRejectAtDepth(helperBody, 1, 0);
}

// Derive the expected auth level from a route handler.
//   assertInstanceAdmin -> instance_admin
//   assertBoard / assertBoardOrgAccess -> board
//   a top-level `req.actor.type !== "board"` reject in the handler body, or a
//   top-level call to a board-guard helper -> board
//   otherwise -> null (agent-callable, or gated by a domain-specific helper)
//
// Only top-of-body gates count: a board-reject reached only through a sub-branch
// (e.g. `if (filter === "me")`) or an agent-success path leaves the route
// agent-callable, so it is not classified board-only.
function deriveAuthLevel(block: AuthBlock | undefined, includeLifecycleHelper = false): "instance_admin" | "board" | null {
  if (!block) return null;
  const text = block.text.replace(AGENT_ALLOW_GUARD, " ").replace(REQUEST_FIELD_GUARD, " ");
  let sawBoard = false;
  let sawIa = false;
  if (BOARD_ASSERT.test(text) || (includeLifecycleHelper && BOARD_LIFECYCLE_ASSERT.test(text))) sawBoard = true;
  if (IA_ASSERT.test(text)) sawIa = true;
  if (sawIa) return "instance_admin";
  if (sawBoard) return "board";

  const raw = block.text;
  const arrow = raw.lastIndexOf("=>");
  if (arrow === -1) return null;
  const bodyOpen = raw.indexOf("{", arrow);
  if (bodyOpen === -1) return null;
  const bodyDepth = braceDepthUpTo(raw, bodyOpen) + 1;

  if (hardBoardRejectAtDepth(raw, bodyDepth, bodyOpen)) return "board";

  const bodies = functionBodies(block.file);
  for (const m of raw.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const callPos = m.index!;
    if (callPos < bodyOpen) continue;
    if (braceDepthUpTo(raw, callPos) !== bodyDepth) continue;
    if (bodies.has(m[1]) && isBoardGuardHelper(bodies.get(m[1])!)) return "board";
  }
  return null;
}

const { byRoute: authRouteBlocks, unresolvedBareConstants } = buildAuthRouteBlocks();

// ── Design decision (SUP-16341, AC#5) ──────────────────────────────────────
//
// Two designs were considered for keeping the spec's auth metadata honest:
//
//   Design A (chosen): keep the spec's auth level data-driven (the
//   BOARD_ONLY_OPERATIONS / INSTANCE_ADMIN_OPERATIONS / PUBLIC_OPERATIONS sets
//   in openapi.ts) and extend this test's detector so it FAILS whenever a
//   handler enforces a board/instance-admin guard that the spec no longer
//   reflects. Drift is caught at the boundary: the detector classifies each
//   handler, the spec publishes its own level, and the regression guard below
//   asserts the two agree.
//
//   Design B (deferred): make the guard itself the single source of truth —
//   annotate each route with an explicit `auth: "board" | "agent" | …` that
//   both the runtime guard and the OpenAPI generator read, so the two can
//   never diverge.
//
// Design B is the more durable fix (one source of truth, no detector
// heuristics, no allowlist to keep in sync). It was deferred because it touches
// the route-registration surface across every route file plus the OpenAPI
// generator and the guard, which exceeds this ticket's bounded footprint
// (≤5 files, one PR). Design A closes the concrete over-promise (board-reject
// routes advertising AgentBearerAuth) and adds a CI guard so future drift of
// this class fails the build. Revisit Design B when the route-registration
// layer gets a broader refactor that can absorb a per-route auth annotation.

describe("openapi auth parity (SUP-14798)", () => {
  const spec = buildOpenApiSpec();

  function operation(method: string, routePath: string) {
    const pathItem = spec.paths?.[routePath];
    return pathItem?.[method.toLowerCase()];
  }

  function splitAuthRoute(route: string): [string, string] {
    const [method, routePath] = route.split(" ");
    return [method, routePath];
  }

  function authorizationActor(route: string): string | undefined {
    const [method, routePath] = splitAuthRoute(route);
    return operation(method, routePath)?.["x-paperclip-authorization"]?.actor;
  }

  function hasAgentBearerAuth(route: string): boolean {
    const [method, routePath] = splitAuthRoute(route);
    const security = operation(method, routePath)?.security ?? [];
    return security.some((req: Record<string, unknown>) => AGENT_BEARER in req);
  }

  it("reproduces the issue's 51 board + 7 instance-admin closure counts", () => {
    expect(ISSUE_BOARD_ROUTES).toHaveLength(51);
    expect(ISSUE_INSTANCE_ADMIN_ROUTES).toHaveLength(7);
    expect(DISCOVERED_BOARD_ROUTES).toHaveLength(10);
    expect(SUP16341_BOARD_ROUTES).toHaveLength(38);
  });

  it("resolves every bare-constant route registration (no silent skips)", () => {
    // A `router.<method>(SOME_CONST, …)` registration whose constant is not in
    // BARE_PATH_CONSTANTS would otherwise slip past the auth-parity guard — exactly
    // how SUP-14798's 61-route blind spot accumulated. Fail loudly, naming it.
    expect(
      unresolvedBareConstants,
      `unresolvable bare-constant route registrations:\n${unresolvedBareConstants.join("\n")}`,
    ).toEqual([]);
  });

  it("publishes the correct actor for every board route and omits AgentBearerAuth", () => {
    for (const route of BOARD_ROUTES) {
      expect(
        authorizationActor(route),
        `${route} should publish x-paperclip-authorization.actor = "board"`,
      ).toBe("board");
      expect(hasAgentBearerAuth(route), `${route} must not offer AgentBearerAuth`).toBe(false);
    }
  });

  it("publishes instance_admin (board + instanceAdmin) for every instance-admin route and omits AgentBearerAuth", () => {
    for (const route of INSTANCE_ADMIN_ROUTES) {
      const [method, routePath] = splitAuthRoute(route);
      const op = operation(method, routePath);
      expect(op?.["x-paperclip-authorization"], `${route} x-paperclip-authorization`).toEqual({
        actor: "board",
        instanceAdmin: true,
      });
      expect(hasAgentBearerAuth(route), `${route} must not offer AgentBearerAuth`).toBe(false);
    }
  });

  it("backs every closure route with a matching base assertion in its handler", () => {
    // Derive the expected level from the handler and require it to match the
    // closure's expectation. A closure route whose handler has no base assertion
    // (after ignoring assert calls gated behind an agent allow-guard) is
    // unclassifiable and fails, naming the route.
    const cases: Array<{ route: string; level: "board" | "instance_admin" }> = [
      ...BOARD_ROUTES.map((route) => ({ route, level: "board" as const })),
      ...INSTANCE_ADMIN_ROUTES.map((route) => ({ route, level: "instance_admin" as const })),
    ];

    for (const { route, level } of cases) {
      const block = authRouteBlocks.get(route);
      expect(
        block,
        `${route}: could not locate its route registration in server/src/routes (cannot classify)`,
      ).toBeDefined();
      const derived = deriveAuthLevel(block, true);
      expect(
        derived,
        `${route}: handler has no ${
          level === "board" ? "assertBoard/assertBoardOrgAccess" : "assertInstanceAdmin"
        } call (cannot classify as ${level})`,
      ).toBe(level);
    }
  });

  it("does not publish any board/instance-admin handler as agent-callable (regression guard)", () => {
    // For every route the document exposes whose handler unconditionally calls a
    // base board/instance-admin assertion, the document must agree. A NEW
    // board-only route registered without an allowlist entry publishes as
    // "board_or_agent" and fails here. Routes that cannot be classified (named
    // handlers, domain-specific helpers) are not asserted.
    const violations: string[] = [];
    for (const [route, block] of authRouteBlocks) {
      const derived = deriveAuthLevel(block);
      if (derived === null) continue;
      const actor = authorizationActor(route);
      if (actor !== "board") {
        violations.push(
          `${route} in ${block.file}: handler unconditionally calls a ${derived} assertion but publishes actor "${actor}"`,
        );
      }
    }
    expect(violations, `board-only routes published as agent-callable:\n${violations.join("\n")}`).toEqual([]);
  });

  it.each([
    "GET /api/companies/{companyId}/assigned-work-invariant",
    "GET /api/companies/{companyId}/tool-icons",
  ])("publishes the board-only handler contract for %s", route => {
    const [method, routePath] = splitAuthRoute(route);
    const block = authRouteBlocks.get(route);
    expect(block, `${route} handler must exist`).toBeDefined();
    expect(deriveAuthLevel(block!), `${route} handler must require a board actor`).toBe("board");
    const op = operation(method, routePath);
    expect(op?.["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(op?.security).toEqual(BOARD_SECURITY);
    expect(hasAgentBearerAuth(route)).toBe(false);
  });

  it("publishes board-only auth for the summary-slots generate route (SUP-16339)", () => {
    // The generate handler enforces board-only through a named helper
    // (assertCanGenerateSummary: `if (req.actor.type !== "board") throw
    // forbidden("Only board operators can generate summaries.")`). That guard is
    // invisible to the assertBoard-based detector above, so the route would
    // silently default to board_or_agent + AgentBearerAuth unless pinned here.
    const route = "POST /api/companies/{companyId}/summary-slots/{scopeKind}/{slotKey}/generate";
    const [method, routePath] = splitAuthRoute(route);
    const op = operation(method, routePath);
    expect(op, `${route} must be present in the OpenAPI document`).toBeDefined();
    expect(op?.["x-paperclip-authorization"], `${route} actor`).toEqual({ actor: "board" });
    expect(hasAgentBearerAuth(route), `${route} must not offer AgentBearerAuth`).toBe(false);
    expect(op?.security, `${route} security`).toEqual(BOARD_SECURITY);

    // The advertised board-only requirement must match what the handler enforces.
    // Bind to the generate route's registration block (not the whole file), so the
    // test fails if the route stops invoking its board-only guard.
    const block = authRouteBlocks.get(route);
    expect(
      block,
      `${route}: could not locate its route registration in server/src/routes (cannot bind guard)`,
    ).toBeDefined();
    expect(
      block?.text,
      `${route}: handler must invoke the board-only guard assertCanGenerateSummary inline`,
    ).toMatch(/assertCanGenerateSummary\s*\(\s*req\s*,\s*companyId\s*\)/);

    // …and the guard it invokes must itself be board-only: it rejects any
    // non-board actor with 403 before generation runs.
    const source = fs.readFileSync(path.join(ROUTES_DIR, "summary-slots.ts"), "utf8");
    const guardBody = source.match(/async function assertCanGenerateSummary\b[\s\S]*?\n  \}/)?.[0];
    expect(
      guardBody,
      "assertCanGenerateSummary helper not found in summary-slots.ts",
    ).toBeDefined();
    expect(
      guardBody,
      "assertCanGenerateSummary must reject a non-board actor with 403",
    ).toMatch(/req\.actor\.type\s*!==\s*["'`]board["'`]/);
    expect(guardBody).toContain("Only board operators can generate summaries.");
  });

  it("registers the previously-duplicated stalled-review-decision path exactly once", () => {
    const source = fs.readFileSync(path.join(ROUTES_DIR, "openapi.ts"), "utf8");
    const needle = 'path: "/api/issues/{id}/stalled-review-decision"';
    const count = source.split(needle).length - 1;
    expect(count, `POST /api/issues/{id}/stalled-review-decision should be registered exactly once`).toBe(1);
  });

  it("documents the merge release 409 as either a card refusal or a publication outcome", () => {
    for (const routePath of ["/api/issues/{id}/merge-arming/release", "/api/issues/{id}/merge-arming/release-override"]) {
      const schema = JSON.stringify(
        (operation("post", routePath) as any)?.responses?.["409"]?.content?.["application/json"]?.schema,
      );
      expect(schema, `${routePath} 409`).toContain("outcome");
      expect(schema, `${routePath} 409`).toMatch(/"error"|Error/);
    }
  });

  it("board and instance-admin routes carry the board-only security requirement", () => {
    for (const route of [...BOARD_ROUTES, ...INSTANCE_ADMIN_ROUTES]) {
      const [method, routePath] = splitAuthRoute(route);
      const security = operation(method, routePath)?.security;
      expect(security, `${route} security`).toEqual(BOARD_SECURITY);
    }
  });
});

describe("routine executionWorkspacePreference contract (SUP-21022)", () => {
  const routineSpec = buildOpenApiSpec() as any;
  const bodyProperty = (routePath: string, method: "post" | "patch") =>
    routineSpec.paths[routePath][method].requestBody.content["application/json"].schema.properties
      .executionWorkspacePreference;

  it("omits reuse_existing from the create and update enums", () => {
    for (const [routePath, method] of [
      ["/api/companies/{companyId}/routines", "post"],
      ["/api/routines/{id}", "patch"],
    ] as const) {
      const property = bodyProperty(routePath, method);
      const values = JSON.stringify(property);
      expect(values, `${method} ${routePath}`).toContain("shared_workspace");
      expect(values, `${method} ${routePath}`).not.toContain("reuse_existing");
    }
  });

  it("documents the policy 422 on create and update", () => {
    expect(routineSpec.paths["/api/companies/{companyId}/routines"].post.responses["422"]).toBeDefined();
    expect(routineSpec.paths["/api/routines/{id}"].patch.responses["422"]).toBeDefined();
  });
});

describe("issue PATCH record-only OpenAPI contract", () => {
  it("exposes the two refusal codes without restricting other PATCH errors", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    expect(res.status).toBe(200);
    expect(
      res.body.paths["/api/issues/{id}"].patch.responses["403"]
        .content["application/json"].schema,
    ).toEqual({
      anyOf: [
        { $ref: "#/components/schemas/IssuePatchRecordOnlyForbidden" },
        { $ref: "#/components/schemas/Error" },
      ],
    });
    expect(
      res.body.components.schemas.IssuePatchRecordOnlyForbidden.properties.details.properties.reason,
    ).toMatchObject({
      type: "string",
      enum: ["record_only_self_assignee", "record_only_not_authorized"],
    });
    expect(res.body.components.schemas.Error.properties).toEqual({ error: { type: "string" } });
  });
});


describe("heartbeat run ID OpenAPI contract", () => {
  it("publishes the runtime UUID constraint and 400 response on all agent-router run endpoints", async () => {
    const response = await request(createApp()).get("/api/openapi.json");
    expect(response.status).toBe(200);
    const paths = response.body.paths;
    let checked = 0;
    for (const [path, operations] of Object.entries(paths)) {
      if (!path.startsWith("/api/heartbeat-runs/{runId}") || path.endsWith("/issues")) continue;
      for (const operation of Object.values(operations as Record<string, any>)) {
        const parameter = operation.parameters.find((param: { name: string }) => param.name === "runId");
        expect(parameter.schema.pattern).toEqual(expect.any(String));
        const pattern = new RegExp(parameter.schema.pattern);
        for (const id of [
          "aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa",
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "AAAAAAAA-AAAA-5AAA-BAAA-AAAAAAAAAAAA",
        ]) expect(pattern.test(id), id).toBe(true);
        for (const id of [
          "undefined", "not-a-uuid", " aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ",
          "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa", "aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa",
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n",
        ]) expect(pattern.test(id), JSON.stringify(id)).toBe(false);
        expect(operation.responses["400"]).toBeDefined();
        checked++;
      }
    }
    expect(checked).toBe(12);
  });
});


it("documents explicit owner removals in the timeline response event enum", () => {
  const spec = buildOpenApiSpec() as any;
  const schema = spec.paths["/api/companies/{companyId}/timeline"].get.responses["200"].content["application/json"].schema;
  expect(schema.properties.events.items.properties.kind.enum).toEqual([
    "created", "commented", "approved", "delegated", "assigned", "unassigned",
  ]);
});

it("documents canonical saved-resource links in catalog team install responses", () => {
  const operation = buildOpenApiSpec().paths["/api/companies/{companyId}/teams/catalog/{catalogId}/install"].post;
  expect(operation.description).toContain("resourceLinks");
  const schema = operation.responses[201].content["application/json"].schema;
  expect(schema.required).toContain("resourceLinks");
  expect(schema.properties.resourceLinks.items.properties.kind.enum).toEqual(["agent", "project", "routine"]);
  expect(schema.properties.resourceLinks.items.required).toEqual(["kind", "id", "name", "href"]);
});

it("documents runtimeConfig.aiConnection modes and hiring verification on POST /api/companies/{companyId}/agent-hires", () => {
  const operation = buildOpenApiSpec().paths["/api/companies/{companyId}/agent-hires"].post;
  expect(operation.description).toContain("runtimeConfig.aiConnection");
  expect(operation.description).toContain("shared");
  expect(operation.description).toContain("responsible_user");
  expect(operation.description).toContain("router");
  expect(operation.description).toContain("GET /api/companies/{companyId}/ai-connections");
  expect(operation.description).toContain("test-environment");
  expect(operation.description).toContain("lifecycleState");
  expect(operation.description).toContain("ready");

  const bodySchema = operation.requestBody.content["application/json"].schema;
  const aiConnectionSchema = bodySchema.properties.runtimeConfig.properties.aiConnection;
  expect(aiConnectionSchema.description).toContain("shared");
  expect(aiConnectionSchema.description).toContain("responsible_user");
  expect(aiConnectionSchema.description).toContain("router");

  const collectModeVariants = (node: any): any[] => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node.oneOf)) return node.oneOf.flatMap(collectModeVariants);
    if (node.properties?.mode?.enum?.length === 1) return [node];
    return [];
  };
  const byMode = new Map(
    collectModeVariants(aiConnectionSchema).map((variant) => [variant.properties.mode.enum[0], variant]),
  );
  expect(byMode.get("shared")?.description).toMatch(/single saved company/i);
  expect(byMode.get("responsible_user")?.description).toMatch(/personal default/i);
  expect(byMode.get("router")?.description).toMatch(/pool/i);
  expect(byMode.get("router")?.description).toMatch(/never.*single saved connection|not.*single saved connection/i);
});

describe("GET /api/openapi.json deployment-mode authentication", () => {
  it("requires an authenticated actor in authenticated mode while keeping local_trusted open", async () => {
    const buildModeApp = (
      deploymentMode: "local_trusted" | "authenticated",
      actorType?: "none" | "board" | "agent",
    ) => {
      const app = express();
      if (actorType) {
        app.use((req, _res, next) => {
          req.actor = { type: actorType } as typeof req.actor;
          next();
        });
      }
      app.use("/api", openApiRoutes({ deploymentMode }));
      app.use(errorHandler);
      return app;
    };

    await request(buildModeApp("local_trusted", "none"))
      .get("/api/openapi.json")
      .expect(200);

    await request(buildModeApp("authenticated"))
      .get("/api/openapi.json")
      .expect(401);

    await request(buildModeApp("authenticated", "none"))
      .get("/api/openapi.json")
      .expect(401);

    await request(buildModeApp("authenticated", "board"))
      .get("/api/openapi.json")
      .expect(200);

    await request(buildModeApp("authenticated", "agent"))
      .get("/api/openapi.json")
      .expect(200);
  });
});
