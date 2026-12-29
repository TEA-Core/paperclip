import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PaperclipApiClient } from "./client.js";
import { readConfigFromEnv, type PaperclipMcpConfig } from "./config.js";
import { createToolDefinitions, type CreateToolDefinitionsOptions } from "./tools.js";

const STRICT_INPUT_TOOLS = new Set(["paperclipCreateIssue", "paperclipUpdateIssue"]);

export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2_000;

export async function resolveEnableInteractiveDecisionViews(
  client: PaperclipApiClient,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const health = await client.requestJson<{
      features?: { interactiveDecisionViewsEnabled?: unknown };
    }>("GET", "/health", { signal: controller.signal });
    return health?.features?.interactiveDecisionViewsEnabled === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createPaperclipMcpServer(
  config: PaperclipMcpConfig = readConfigFromEnv(),
  options: CreateToolDefinitionsOptions = {},
) {
  const server = new McpServer({
    name: "paperclip",
    version: "0.1.0",
  });

  const client = new PaperclipApiClient(config);
  const tools = createToolDefinitions(client, {
    enableInteractiveDecisionViews: options.enableInteractiveDecisionViews === true,
  });
  for (const tool of tools) {
    // Issue create/update register the full strict object so the SDK refuses
    // unknown top-level fields (e.g. monitorNextCheckAt) instead of stripping
    // them. Tools with an output schema register the full object too. Other
    // tools keep the shape, which ignores stray keys.
    const inputSchema =
      STRICT_INPUT_TOOLS.has(tool.name) || tool.outputSchema ? tool.schema : tool.schema.shape;
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    }, tool.execute);
  }

  return {
    server,
    tools,
    client,
  };
}

export async function runServer(config: PaperclipMcpConfig = readConfigFromEnv()) {
  const client = new PaperclipApiClient(config);
  const enableInteractiveDecisionViews = await resolveEnableInteractiveDecisionViews(client);
  const { server } = createPaperclipMcpServer(config, { enableInteractiveDecisionViews });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
