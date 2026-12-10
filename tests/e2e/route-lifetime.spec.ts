import http from "node:http";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import { test as routed } from "./helpers/routed-test";

let completed = false;
const test = routed.extend({
  context: async ({ context }, use) => {
    completed = false;
    await use(context);
    expect(completed).toBe(true);
  },
});

test("a late fetched JSON body finishes before context teardown", async ({ page }) => {
  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ healthy: true }));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP server address");
  const url = `http://127.0.0.1:${address.port}/api/health`;
  const fetched = new EventEmitter();
  const ready = once(fetched, "response");
  await page.route(url, async route => {
    try {
      const response = await route.fetch();
      fetched.emit("response");
      await delay(50);
      const body = await response.json();
      expect(body).toEqual({ healthy: true });
      await route.fulfill({ response, json: { ...body, managed: true } });
      completed = true;
    } finally {
      server.close();
    }
  });
  await page.goto("data:text/html,<h1>Task preserved</h1>");
  await page.evaluate(url => { void fetch(url).catch(() => {}); }, url);
  await ready;
});
