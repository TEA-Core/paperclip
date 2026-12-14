import { expect, test, type APIRequestContext, type APIResponse, type Page, type WebSocketRoute } from "@playwright/test";

type SocketPair = { client: WebSocketRoute; server: WebSocketRoute };
type RealtimeControl = { until: number; sockets: Set<SocketPair> };
const realtime = new WeakMap<Page, RealtimeControl>();
const outageClose = { code: 1013, reason: "Simulated outage" };

async function closeSockets(control: RealtimeControl) {
  const sockets = [...control.sockets];
  control.sockets.clear();
  await Promise.all(sockets.flatMap(({ client, server }) => [client.close(outageClose), server.close(outageClose)]));
}

export function installDisconnectResilienceFixtures() {
  test.describe.configure({ timeout: 90_000 });
  test.use({ actionTimeout: 10_000 });
  test.beforeEach(async ({ page }) => {
    const control: RealtimeControl = { until: 0, sockets: new Set() };
    realtime.set(page, control);
    // Intercept before navigation, including the first connection while its
    // server handshake is still pending. Reloads use the same outage deadline.
    await page.routeWebSocket("**/api/companies/*/events/ws", async client => {
      if (Date.now() < control.until) { await client.close(outageClose); return; }
      const server = client.connectToServer();
      const pair = { client, server };
      control.sockets.add(pair);
      // Custom close handlers must preserve Playwright's normal forwarding.
      client.onClose((code, reason) => control.sockets.delete(pair) ? server.close({ code, reason }) : undefined);
      server.onClose((code, reason) => control.sockets.delete(pair) ? client.close({ code, reason }) : undefined);
    });
  });

  test.afterEach(async ({ page }) => {
    const control = realtime.get(page);
    if (!control) return;
    control.until = Infinity;
    await closeSockets(control);
    realtime.delete(page);
  });
}

export async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

export async function fixture(request: APIRequestContext) {
  const company = await json(await request.post("/api/companies", { data: { name: `Disconnect recovery ${Date.now()}` } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
    data: { title: "Keep this task visible", description: "Saved task context stays visible.", status: "backlog", assigneeAgentId: null, assigneeUserId: null },
  }));
  return { company, issue, route: `/${company.issuePrefix}/issues/${issue.identifier}` };
}

export async function outage(page: Page) {
  let until = Date.now() + 20_000;
  let failures = 0;
  const control = realtime.get(page);
  if (!control) throw new Error("Realtime interception must be installed before navigation");
  control.until = until;
  await page.route("**/api/**", async route => {
    if (Date.now() >= until) return route.fallback();
    failures += 1;
    await route.fulfill({ status: 503, json: { error: "tenant_app_unavailable" } });
  });
  await closeSockets(control);
  return {
    get until() { return until; },
    failures: () => failures,
    end() {
      until = Date.now();
      control.until = until;
    },
  };
}

export async function expectReconnecting(page: Page) {
  await expect(page.locator('[data-connection-status="reconnecting"]')).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByText("tenant_app_unavailable", { exact: false })).toHaveCount(0);
  await expect(page.locator('p.text-destructive, span.text-destructive, div.text-destructive, [role="alert"]')
    .filter({ hasNotText: /^Danger Zone$/ }).filter({ visible: true })).toHaveCount(0);
}

export async function expectCachedTask(page: Page, issue: { id: string; title: string }) {
  await expect.poll(() => page.evaluate(task => Object.entries(localStorage).some(([key, value]) => {
    if (!key.startsWith("paperclip:query-cache:v1:")) return false;
    try {
      const record = JSON.parse(value) as { state?: { queries?: Array<{ state?: { data?: { id?: string; title?: string } } }> } };
      return record.state?.queries?.some(query => query.state?.data?.id === task.id && query.state.data.title === task.title) ?? false;
    } catch { return false; }
  }), issue)).toBe(true);
}
