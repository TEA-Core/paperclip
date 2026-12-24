import { expect, test } from "@playwright/test";
import { installDisconnectResilienceFixtures, json, fixture, outage, expectReconnecting, expectCachedTask } from "./fixtures/disconnect-resilience";

installDisconnectResilienceFixtures();

test("a reload during a 20-second outage restores settings, sidebar and a recent task", async ({ page, request }) => {
  const data = await fixture(request);
  try {
    await page.goto(data.route);
    await expect(page.getByTestId("task-chat-history-content")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("issue-detail-header").getByRole("heading", { name: data.issue.title, exact: true })).toBeVisible();
    await expectCachedTask(page, data.issue);
    await page.getByRole("button", { name: "Open account menu", exact: true }).click();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    await expect(page.locator('input[type="text"]').first()).toHaveValue(data.company.name);
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("paperclip:query-cache:v1:") && key.endsWith(":root")))).toBe(true);
    await outage(page);
    await page.reload();
    await expect(page.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    await expect(page.locator('input[type="text"]').first()).toHaveValue(data.company.name);
    await expectReconnecting(page);
    await page.goBack();
    await expect(page.getByRole("link").filter({ hasText: data.issue.title }).first()).toBeVisible();
    await expect(page.getByTestId("issue-detail-header").getByRole("heading", { name: data.issue.title, exact: true })).toBeVisible();
    await expectReconnecting(page);
    await expect(page.getByText(data.issue.description, { exact: true }).first()).toBeVisible();
    await expect(page.locator('[data-connection-status="back_online"]')).toBeVisible({ timeout: 35_000 });
  } finally {
    await request.patch(`/api/companies/${data.company.id}`, { data: { status: "archived" } });
  }
});

test("a legacy Inbox reload retains its saved task rows during a 20-second outage", async ({ page, request }) => {
  const data = await fixture(request);
  try {
    const session = await json(await request.get("/api/auth/get-session"));
    await json(await request.patch(`/api/issues/${data.issue.id}`, { data: { status: "todo", assigneeUserId: session.user.id } }));
    // Serve complete server-derived settings throughout reloads without
    // retaining route.fetch responses that can be disposed during teardown.
    const [experimental, preferences] = await Promise.all([
      request.get("/api/instance/settings/experimental").then(json),
      request.get("/api/workspace-preferences/me").then(json),
    ]);
    await page.route("**/api/instance/settings/experimental", route => route.fulfill({
      json: { ...experimental, enableClassicTaskInterface: true, enableStreamlinedUi: false },
    }));
    await page.route("**/api/workspace-preferences/me", route => route.fulfill({
      json: { ...preferences, coordinatorWorkspaceEnabled: false },
    }));
    await page.goto(`/${data.company.issuePrefix}/inbox/all`);
    const row = page.locator("[data-inbox-item]").filter({ hasText: data.issue.title });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(id => Object.entries(localStorage).some(([key, value]) => {
      if (!key.startsWith("paperclip:query-cache:v1:")) return false;
      try {
        return JSON.parse(value).state?.queries?.some((query: { queryKey: unknown[]; state: { data?: Array<{ id: string }> } }) =>
          query.queryKey.includes("compact") && Array.isArray(query.state.data) && query.state.data.some(task => task.id === id)) ?? false;
      } catch { return false; }
    }), data.issue.id)).toBe(true);
    await outage(page);
    await page.reload();
    await expectReconnecting(page);
    await expect(row).toBeVisible();
    await expect(page.getByRole("status", { name: "Loading tasks" })).toHaveCount(0);
    await expect(page.locator('[data-connection-status="back_online"]')).toBeVisible({ timeout: 35_000 });
    await expect(row).toBeVisible();
  } finally {
    await request.patch(`/api/companies/${data.company.id}`, { data: { status: "archived" } });
  }
});

for (const status of [403, 404]) test(`a genuine ${status} replaces cached task content with readable copy`, async ({ page, request }) => {
  const data = await fixture(request);
  try {
    await page.goto(data.route);
    await expect(page.getByTestId("task-chat-history-content")).toBeVisible({ timeout: 30_000 });
    await expectCachedTask(page, data.issue);
    await page.route("**/api/companies/*/issues/chat-bootstrap", route => route.fulfill({ status, json: { error: status === 403 ? "forbidden" : "not_found" } }));
    await page.route("**/api/issues/*?view=core", route => route.fulfill({ status, json: { error: status === 403 ? "forbidden" : "not_found" } }));
    await page.reload();
    await expect(page.getByText(status === 403 ? "You don’t have permission to do that." : "This item doesn’t exist or was moved.", { exact: true })).toBeVisible();
    await expect(page.getByTestId("issue-detail-header")).toHaveCount(0);
    await expect(page.locator("[data-connection-status]")).toHaveCount(0);
  } finally {
    await request.patch(`/api/companies/${data.company.id}`, { data: { status: "archived" } });
  }
});

test("signing out clears saved query data before a later outage reload", async ({ page, request }) => {
  const data = await fixture(request);
  let signedOut = false;
  const additionalCompanies: Array<{ id: string }> = [];
  try {
    // Exercise native Storage deletion with multiple company records; a
    // single-company run can conceal key reordering during removal.
    for (let i = 0; i < 6; i += 1) additionalCompanies.push(await json(await request.post("/api/companies", { data: { name: `Sign-out cache scope ${i}` } })));
    await page.goto(data.route);
    await expect(page.getByTestId("task-chat-history-content")).toBeVisible({ timeout: 30_000 });
    await expectCachedTask(page, data.issue);
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key =>
      key.startsWith("paperclip:query-cache:v1:") && !key.endsWith(":active")).length)).toBeGreaterThanOrEqual(8);
    await page.getByRole("button", { name: "Open account menu", exact: true }).click();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    await outage(page);
    await page.route("**/api/auth/get-session", route => signedOut ? route.fulfill({ status: 200, json: null }) : route.fallback());
    await page.route("**/api/auth/sign-out", route => {
      signedOut = true;
      return route.fulfill({ status: 200, json: { success: true } });
    });
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect.poll(() => signedOut).toBe(true);
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("paperclip:query-cache:v1:")))).toEqual([]);
    await page.goto(data.route);
    await expect(page.getByTestId("issue-detail-header")).toHaveCount(0);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("paperclip:query-cache:v1:")))).toEqual([]);
  } finally {
    for (const company of additionalCompanies) await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
    await request.patch(`/api/companies/${data.company.id}`, { data: { status: "archived" } });
  }
});


test("a restored title draft cannot overwrite an edit made after its cached base", async ({ page, request }) => {
  const data = await fixture(request);
  const draft = "My restored title B";
  const newer = "A newer server title C";
  let releaseReads!: () => void;
  const gate = new Promise<void>(resolve => { releaseReads = resolve; });
  let replayWrites = 0;
  page.on("request", incoming => {
    if (incoming.method() === "PATCH" && incoming.postDataJSON()?.title === draft) replayWrites += 1;
  });
  try {
    await page.goto(data.route);
    await expect(page.getByTestId("task-chat-history-content")).toBeVisible({ timeout: 30_000 });
    await expectCachedTask(page, data.issue);
    const session = await json(await request.get("/api/auth/get-session"));
    const owner = session.user.id as string;
    const key = `paperclip:inline-draft:v2:${owner}:issue:${data.issue.id}:title`;
    await page.evaluate(({ key, draft, base }) => localStorage.setItem(key, JSON.stringify({ version: 1, draft, base })), { key, draft, base: data.issue.title });
    const paths = new Set([data.issue.id, data.issue.identifier].map(ref => `/api/issues/${ref}`.toLowerCase()));
    await page.route("**/api/issues/**", async route => {
      if (route.request().method() === "GET" && paths.has(new URL(route.request().url()).pathname.toLowerCase())) await gate;
      await route.fallback();
    });
    await json(await request.patch(`/api/issues/${data.issue.id}`, { data: { title: newer } }));
    const verifiedSession = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/get-session" && response.ok());
    await page.reload();
    await verifiedSession;
    const editor = page.getByTestId("issue-detail-header").locator("textarea");
    await expect(editor).toHaveValue(draft, { timeout: 30_000 });
    expect(replayWrites).toBe(0);
    releaseReads();
    await expect(editor).toHaveAttribute("aria-invalid", "true", { timeout: 30_000 });
    await expect(editor).toHaveValue(draft);
    expect((await json(await request.get(`/api/issues/${data.issue.id}`))).title).toBe(newer);
    expect(await page.evaluate(key => localStorage.getItem(key), key)).toContain(draft);
    expect(replayWrites).toBe(0);
  } finally {
    releaseReads();
    await page.unroute("**/api/issues/**");
    await request.patch(`/api/companies/${data.company.id}`, { data: { status: "archived" } });
  }
});
