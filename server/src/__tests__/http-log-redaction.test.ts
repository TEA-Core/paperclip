import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { Writable } from "node:stream";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import express from "express";
import pino from "pino";
import { pinoHttp } from "pino-http";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { errorHandler } from "../middleware/error-handler.js";
import { testAdapterEnvironmentSchema } from "@paperclipai/shared";
import { createHttpLogger } from "../middleware/logger.js";

it("redacts a routine caller run token on ordinary HTTP routes", async () => {
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
  const app = express();
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  await request(app).get("/api/health").set("X-Paperclip-Source-Run-Token", "private-routine-caller-token");
  expect(chunks.join("")).not.toContain("private-routine-caller-token");
});

it("redacts the local board page's operator token", async () => {
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
  const app = express();
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  await request(app).get("/api/health").set("X-Paperclip-Local-Operator", "private-local-operator-token");
  expect(chunks.join("")).not.toContain("private-local-operator-token");
});

describe("HTTP logger redaction", () => {
  it.each(
    ["pcgt", "pcgw"].flatMap((prefix) =>
      ["warning", "context", "server-error", "bare-error"].map((failureMode) => ({ prefix, failureMode })),
    ),
  )("keeps gateway credentials out of $failureMode logs ($prefix)", async ({ prefix, failureMode }) => {
    // Synthetic credentials with the same UUID + base64url shape as live tokens.
    const headerToken = "pcgt_00000000-0000-4000-8000-000000000001.TESTONLY_header_0123456789abcdefghijklmnopqrs";
    const bodyToken = `${prefix}_00000000-0000-4000-8000-000000000002.TESTONLY_body_0123456789abcdefghijklmnopqrstu`;
    const errorToken = `${prefix}_00000000-0000-4000-8000-000000000003.TESTONLY_error_0123456789abcdefghijklmnopqrst`;
    const body = {
      name: "example.tool",
      arguments: {
        note: `before ${bodyToken} after`,
        nested: [{ echo: bodyToken }],
        // Exercise the observed large-body path, not just tiny payloads.
        padding: "safe text ".repeat(56 * 1024),
      },
    };
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    let receivedRequest: express.Request | undefined;
    app.use(express.json({ limit: "1mb" }));
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/api/tool-gateway/tools/call", (req, res, next) => {
      receivedRequest = req;
      // Redaction must not mutate the input seen by authentication or handlers.
      expect(req.header("x-paperclip-tool-gateway-token")).toBe(headerToken);
      expect(req.header("authorization")).toBe(`Bearer ${errorToken}`);
      expect(req.body).toEqual(body);
      const error = new HttpError(500, `rejected ${errorToken}`, {
        hint: `retry ${errorToken}`,
        nested: [{ echo: bodyToken }],
        expiresAt: new Date("2026-01-02T03:04:05.000Z"),
        callback: new URL(`https://example.test/${errorToken}`),
        value: "diagnostic",
        deep: { a: { b: { c: { d: { e: { f: { g: errorToken } } } } } } },
      });
      if (failureMode === "server-error") return next(error);
      if (failureMode === "bare-error") {
        // Exercise pino-http's independent res.err path without errorContext.
        Object.assign(res, { err: error });
        return res.status(502).json({ error: "failed" });
      }
      if (failureMode === "context") {
        Object.assign(res, {
          __errorContext: {
            error: { message: error.message, details: error.details },
            reqBody: req.body,
            reqParams: req.params,
          },
        });
      }
      return res.status(422).json({ error: "refused" });
    });
    app.use(errorHandler);
    const response = await request(app)
      .post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", headerToken)
      .set("authorization", `Bearer ${errorToken}`)
      .send(body);
    // Inspect the request after the finish listener has emitted the log, not
    // only before logging starts: serializers must not mutate authentication
    // input or parsed tool arguments while building their redacted copies.
    await waitForImmediate();
    expect(receivedRequest?.body).toEqual(body);
    expect(receivedRequest?.header("x-paperclip-tool-gateway-token")).toBe(headerToken);
    const status = failureMode === "server-error" ? 500 : failureMode === "bare-error" ? 502 : 422;
    expect(response.status).toBe(status);
    const output = chunks.join("");
    for (const token of [headerToken, bodyToken, errorToken]) {
      // Avoid dumping the large payload in a failing assertion.
      expect.soft(output.includes(token), `leaked ${token}`).toBe(false);
      expect.soft(output.includes(token.split(".")[1]), "leaked credential suffix").toBe(false);
    }
    const log = JSON.parse(output.trim());
    expect(log.level).toBe(status < 500 ? 40 : 50);
    expect(log.res.statusCode).toBe(status);
    expect(log.req.url).toBe("/api/tool-gateway/tools/call");
    expect(log.req.headers["x-paperclip-tool-gateway-token"]).toBe("[Redacted]");
    expect(log.reqBody).toBe("[REDACTED]");
    if (failureMode === "context" || failureMode === "server-error") {
      expect(log.errorContext).toEqual({ name: "Error" });
    }
    if (status >= 500) {
      expect(log.err.message).toBe("Tool call failed");
    }
  });

  it("logs a circular error detail without throwing", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const details: Record<string, unknown> = { hint: "kept" };
    details.self = details;
    createHttpLogger(pino(stream)).logger.error({ err: new HttpError(500, "failed", details) });
    expect(JSON.parse(chunks.join("").trim()).err.details).toEqual({ hint: "kept", self: "[Circular]" });
  });

  it.each([200, 400, 500])("keeps connector and observability credentials out of %i logs", async status => {
    const canaries = ["configuration-canary", "signing-canary", "client-canary", "bot-canary", "oauth-code-canary", "provider-echo-canary"];
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((req, res, next) => {
      if (req.path.includes("observability")) res.setHeader("x-provider-echo", canaries[0]);
      if (status === 500) { next(new Error(canaries.join(" "))); return; }
      res.status(status).json({ ok: status === 200 });
    });
    app.use(errorHandler);
    const responses = [];
    for (const suffix of ["registration", "install", "resume"]) {
      responses.push(await request(app).post(`/api/chat-endpoints/endpoint/slack/${suffix}`).send({
        credentials: { configurationToken: canaries[0], signingSecret: canaries[1], clientSecret: canaries[2], botToken: canaries[3] },
      }));
    }
    responses.push(await request(app).get("/api/chat-slack/oauth/callback").query({ code: canaries[4], error_description: canaries[5] }));
    responses.push(await request(app).put("/api/companies/company/observability").query({ unexpected: canaries[2] }).set("x-diagnostic", canaries[3]).send({
      credentials: { mode: "replace", apiKey: canaries[0] },
      unexpected: canaries[1],
    }));
    responses.push(await request(app).put("/api/companies/company/observability").send({
      credentials: { mode: "replace", headers: [{ name: "x-custom", value: canaries[1] }] },
      unexpected: canaries[0],
    }));
    for (const response of responses) expect(response.status).toBe(status);
    const output = JSON.stringify({ logs: chunks, responses: responses.map(response => response.body) });
    for (const canary of canaries) expect(output).not.toContain(canary);
  });
  it.each([200,400,500])("keeps Muse OAuth and task payloads out of %i diagnostics",async status=>{
    const chunks:string[]=[];
    const stream=new Writable({write(chunk,_encoding,callback){chunks.push(chunk.toString());callback();}});
    const app=express();app.use(createHttpLogger(pino({redact:[...HTTP_LOG_REDACT_PATHS]},stream)));app.use(express.json());
    const canary="private-muse-payload-canary";
    app.use((_req,res)=>{res.setHeader("Location","https://client.example/callback?code="+canary);res.setHeader("x-provider-prose",canary);if(status>=400)(res as any).err=new Error(canary);res.status(status).json({error:status>=400?"invalid_request":undefined});});
    await request(app).get("/api/muse/v1/oauth/authorize").query({pairing_ticket:canary,state:canary}).set("Referer","https://client.example/?code="+canary);
    for(const path of ["/api/muse/v1/oauth/token","/api/muse/v1/commands","/api/muse/unknown/"+canary])await request(app).post(path).set("Authorization","Bearer "+canary).send({code:canary,code_verifier:canary,refresh_token:canary,arguments:{description:canary}});
    const output=chunks.join("");expect(output).not.toContain(canary);
    const logs=chunks.flatMap(chunk=>chunk.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)));
    expect(logs.length).toBe(4);for(const log of logs){expect(log.req.url).toBe("/api/muse/:protocol");if(status>=400)expect(log.reqBody).toBe("[REDACTED]");}
  });

  it("redacts inbound MCP OAuth codes, PKCE verifiers, refresh tokens and redirect credentials", async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/mcp/paperclip", (_req, res) => res.status(400).json({ error: "invalid_request" }));
    app.post("/mcp/oauth/token", (_req, res) => res.status(400).json({ error: "invalid_grant" }));
    app.get("/mcp/oauth/authorize", (_req, res) => res.redirect("https://client.example/callback?code=redirect-canary"));
    await request(app).post("/mcp/oauth/token").send({ code: "code-canary", code_verifier: "pkce-canary", refresh_token: "refresh-canary" });
    await request(app).get("/mcp/oauth/authorize?state=state-canary");
    await request(app).post("/mcp/paperclip").send({ params: { delivery: { url: "https://receiver.example/callback-path-canary", secret: "whsec_callback-secret-canary" }, _meta: { "ai.paperclip/cloudAuthority": { token: "cloud-authority-canary" } } } });
    expect(chunks.join("")).not.toMatch(/callback-path-canary|callback-secret-canary|cloud-authority-canary/);
    expect(chunks.join("")).not.toMatch(/code-canary|pkce-canary|refresh-canary|redirect-canary|state-canary/);
  });

  it.each([[400, "/api/companies/company/agent-commentary"], [503, "/API/COMPANIES/company/AGENT-COMMENTARY"], [503, "http://localhost/api/companies/company/agent-commentary"]] as const)("keeps rejected commentary content out of %i diagnostics for %s", async (status, url) => {
    const canary = "private-agent-commentary-canary";
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use(express.json());
    app.post("/api/companies/:companyId/agent-commentary", (_req, res) => {
      if (status === 503) (res as any).err = new Error(`Driver echoed ${canary}`);
      res.status(status).end();
    });
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener");
      await new Promise<void>((resolve, reject) => {
        const client = httpRequest({ hostname: "127.0.0.1", port: address.port, method: "POST", path: url, headers: { "content-type": "application/json" } }, res => {
          expect(res.statusCode).toBe(status);
          res.resume(); res.on("end", resolve);
        });
        client.on("error", reject);
        client.end(JSON.stringify({ body: canary, unexpected: canary }));
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    const output = chunks.join("");
    expect(output).not.toContain(canary);
    expect(JSON.parse(output.trim()).reqBody).toBe("[REDACTED]");
  });
  it.each([
    { method: "POST", path: "/api/routine-triggers/public/private-url-canary/fire" },
    { method: "PUT", path: "/api/routine-triggers/public/private-url-canary/fire" },

    {
      method: "POST",
      path: "http://provider.invalid/api/chat-webhooks/../private-url-canary",
    },
    { method: "GET", path: "/api/chat-webhooks/private-url-canary/slack/" },
    { method: "PUT", path: "/API/CHAT-WEBHOOKS/private-url-canary/SLACK" },
    { method: "PATCH", path: "/api/chat-webhooks//private-url-canary" },
    { method: "DELETE", path: "/api/chat-webhooks/private-url-canary/%XX" },
    {
      method: "POST",
      path: "/api/chat-webhooks/private-url-canary/slack/extra",
    },
    { method: "POST", path: "/api/chat-webhooks?payload=private-url-canary" },
    {
      method: "POST",
      path: "http://provider.invalid/api/chat-webhooks/private-url-canary/slack?token=private-url-canary",
    },
  ])(
    "keeps malformed/rejected webhook $method requests content-free",
    async ({ method, path }) => {
      const privateText = "private-rejected-method-body-canary";
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      app.use(express.raw({ type: "*/*" }));
      app.use((_req, res) => {
        (res as any).err = new Error(`SDK error echoed ${privateText}`);
        res.setHeader("x-provider-prose", privateText);
        res.status(405).end();
      });
      const server = createServer(app);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Fixture listener unavailable");
        const body = JSON.stringify({ text: privateText });
        await new Promise<void>((resolve, reject) => {
          const client = httpRequest(
            {
              hostname: "127.0.0.1",
              port: address.port,
              method,
              path,
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
                "x-provider-prose": privateText,
              },
            },
            (res) => {
              expect(res.statusCode).toBe(405);
              res.resume();
              res.on("end", resolve);
            },
          );
          client.on("error", reject);
          client.end(body);
        });
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      const output = chunks.join("");
      expect(output).not.toContain(privateText);
      expect(output).not.toContain("private-url-canary");
      expect(output).not.toContain("provider.invalid");
      const log = JSON.parse(output.trim());
      expect(log.req).toMatchObject({
        method,
        url: path.includes("routine-triggers") ? "/api/routine-triggers/public/:publicId/fire" : "/api/chat-webhooks/:publicId/:provider",
      });
      expect(log.reqBody).toBe("[REDACTED]");
      expect(log.err.message).toBe("Chat webhook request failed");
      expect(log.res).toEqual({ statusCode: 405 });
      expect(log.responseTime).toEqual(expect.any(Number));
    },
  );

  it.each(
    ["raw-json", "raw-form", "raw-text", "parsed-json", "parsed-form"].flatMap(
      (bodyKind) =>
        ["warning", "context-error", "bare-sdk-error"].flatMap((failureMode) =>
          [false, true].map((mountedLogger) => ({
            bodyKind,
            failureMode,
            mountedLogger,
          })),
        ),
    ),
  )(
    "omits private webhook input: $bodyKind / $failureMode / mounted=$mountedLogger",
    async ({ bodyKind, failureMode, mountedLogger }) => {
      const canaries = {
        text: "private-chat-text-canary-9024",
        filename: "private-file-name-canary-7731.txt",
        token: "private-webhook-token-canary-2342",
        sdk: "private-sdk-prose-canary-1148",
      };
      const payload = {
        text: canaries.text,
        files: [{ name: canaries.filename }],
        token: canaries.token,
      };
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
      const app = express();
      const routes = express.Router();
      if (mountedLogger) routes.use(createHttpLogger(testLogger));
      else app.use(createHttpLogger(testLogger));
      routes.use(
        bodyKind === "parsed-json"
          ? express.json()
          : bodyKind === "parsed-form"
            ? express.urlencoded({ extended: false })
            : bodyKind === "raw-text"
              ? express.text({ type: "*/*" })
              : express.raw({ type: "*/*" }),
      );
      routes.post("/chat-webhooks/:publicId/:provider", (req, res) => {
        res.setHeader("x-provider-diagnostic", canaries.sdk);
        const sdkError = Object.assign(
          new Error(`${canaries.sdk}: ${canaries.text} ${canaries.token}`),
          {
            name: canaries.filename,
            request: { body: req.body },
            response: { data: canaries.text },
          },
        );
        if (failureMode === "context-error") {
          (res as any).__errorContext = {
            error: {
              message: sdkError.message,
              stack: sdkError.stack,
              name: sdkError.name,
              raw: sdkError,
            },
            reqBody: req.body,
            reqParams: { ...req.params, private: canaries.filename },
            reqQuery: { text: canaries.text },
          };
        }
        if (failureMode !== "warning") (res as any).err = sdkError;
        res.status(failureMode === "warning" ? 401 : 503).end();
      });
      app.use("/api", routes);
      const contentType = bodyKind.includes("form")
        ? "application/x-www-form-urlencoded"
        : bodyKind === "raw-text"
          ? "text/plain"
          : "application/json";
      const wireBody = bodyKind.includes("form")
        ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
        : JSON.stringify(payload);
      const response = await request(app)
        .post("/api/chat-webhooks/endpoint-1/slack")
        .set("Content-Type", contentType)
        .send(wireBody);
      expect(response.status).toBe(failureMode === "warning" ? 401 : 503);
      const output = chunks.join("");
      const log = JSON.parse(output.trim());
      // Structural absence catches Buffer's numeric-byte representation too;
      // matching plaintext canaries alone would miss that encoding of the body.
      expect(log.reqBody).toBe("[REDACTED]");
      expect(log.reqParams).toBeUndefined();
      expect(log.req.body).toBeUndefined();
      expect(log.req.params).toBeUndefined();
      expect(log.req.query).toBeUndefined();
      expect(log.req.method).toBe("POST");
      expect(log.res.statusCode).toBe(response.status);
      expect(log.res.headers).toBeUndefined();
      expect(log.responseTime).toEqual(expect.any(Number));
      expect(log.level).toBe(failureMode === "warning" ? 40 : 50);
      for (const canary of Object.values(canaries))
        expect(output).not.toContain(canary);
      if (failureMode !== "warning") {
        expect(log.msg).toMatch(/503 — request failed$/);
        expect(log.err.message).toBe("Chat webhook request failed");
        expect(log.err.request).toBeUndefined();
        expect(log.errorContext).toEqual({ name: "Error" });
      }
    },
  );

  it.each(["slack", "github", "discord", "telegram", "microsoft-teams"])(
    "keeps %s webhook request serialization and error-handler SDK prose content-free",
    async (provider) => {
      const privateText = "private-serialized-webhook-text-canary-8124";
      const privateFile = "private-serialized-webhook-file-canary-2443.png";
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      const routes = express.Router();
      routes.use(express.raw({ type: "*/*" }));
      routes.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      routes.post("/chat-webhooks/:publicId/:provider", (req, _res, next) => {
        Object.assign(req.params, { extra: privateFile });
        req.log.warn({ req }, "Webhook fixture rejected");
        const error = Object.assign(new Error(`SDK echoed ${privateText}`), {
          name: privateFile,
        });
        next(error);
      });
      app.use("/api", routes);
      app.use(errorHandler);
      const response = await request(app)
        .post(`/api/chat-webhooks/endpoint-1/${provider}`)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ text: privateText, file: privateFile }));
      expect(response.status).toBe(500);
      const output = chunks.join("");
      expect(output).not.toContain(privateText);
      expect(output).not.toContain(privateFile);
      const logs = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(logs).toHaveLength(2);
      for (const log of logs) {
        expect(log.req.method).toBe("POST");
        expect(log.req.params).toBeUndefined();
        expect(log.req.body).toBeUndefined();
      }
      expect(logs[1].res.statusCode).toBe(500);
      expect(logs[1].reqBody).toBe("[REDACTED]");
      expect(logs[1].errorContext).toEqual({ name: "Error" });
      expect(logs[1].err.message).toBe("Chat webhook request failed");
    },
  );

  it("preserves ordinary request diagnostics outside the exact webhook route", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(express.json());
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/issues/:id", (req, res) => {
      (res as any).__errorContext = {
        error: { name: "Error", message: "ordinary diagnostic" },
        reqBody: req.body,
        reqParams: req.params,
      };
      res.status(422).end();
    });
    await request(app)
      .post("/api/issues/issue-1")
      .send({ title: "ordinary task", token: "redact-me" });
    const log = JSON.parse(chunks.join("").trim());
    expect(log.reqBody).toEqual({
      title: "ordinary task",
      token: "[REDACTED]",
    });
    expect(log.reqParams).toEqual({ id: "issue-1" });
    expect(log.errorContext).toEqual({
      name: "Error",
      message: "ordinary diagnostic",
    });
  });

  it("defines the HTTP auth and cookie header paths that must be redacted", () => {
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.authorization");
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.cookie");
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('res.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain(
      'req.headers["proxy-authorization"]',
    );
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-csrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-xsrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-api-key"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain(
      'req.headers["x-telegram-bot-api-secret-token"]',
    );
    expect(HTTP_LOG_REDACT_PATHS).toContain("reqBody.credentials");
    expect(HTTP_LOG_REDACT_PATHS).toContain("reqBody.credentialValues");
    expect(HTTP_LOG_REDACT_PATHS).toContain("errorContext.details.credentials");
  });

  it("redacts request and response header secrets from pino-http output", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const httpLogger = pinoHttp({ logger });
    const server = createServer((req, res) => {
      httpLogger(req, res);
      res.setHeader("set-cookie", "sid=response-secret");
      res.end("ok");
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected server to listen on an ephemeral TCP port");
      }

      await new Promise<void>((resolve, reject) => {
        const client = httpRequest(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/api/chat-webhooks/endpoint-1/telegram",
            headers: {
              authorization: "Bearer auth-secret",
              cookie: "sid=request-secret",
              "set-cookie": "proxy-secret",
              "x-telegram-bot-api-secret-token":
                "telegram-webhook-canary-534c28",
            },
          },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", reject);
        client.end();
      });

      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    expect(output).not.toMatch(
      /auth-secret|request-secret|proxy-secret|response-secret|telegram-webhook-canary-534c28/,
    );

    const log = JSON.parse(output.trim()) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(log.req.headers.authorization).toBe("[Redacted]");
    expect(log.req.headers.cookie).toBe("[Redacted]");
    expect(log.req.headers["set-cookie"]).toBe("[Redacted]");
    expect(log.req.headers["x-telegram-bot-api-secret-token"]).toBe(
      "[Redacted]",
    );
    expect(log.res.headers["set-cookie"]).toBe("[Redacted]");
  });

  it.each([200, 401, 403, 500])("redacts Runner tool scope credentials from HTTP %i logs", async status => {
    const capability = "runner-tool-scope-capability-canary";
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    const path = "/mcp/native-runs/00000000-0000-4000-8000-000000000762";
    app.post(path, (_req, res) => { res.status(status).json({ status }); });

    await request(app).post(path)
      .set("X-Paperclip-Runner-Scope-Token", "Bearer " + capability)
      .send({}).expect(status);

    expect(chunks.join("")).not.toContain(capability);
    const log = JSON.parse(chunks.join("").trim());
    expect(log.req.headers["x-paperclip-runner-scope-token"]).toBe("[Redacted]");
    expect(log.req.url).toBe(path);
    expect(log.res.statusCode).toBe(status);
  });

  it.each([200, 403, 500])("redacts runtime GitHub capabilities from HTTP %i logs", async (status) => {
    const capability = "runtime-github-capability-canary";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/runtime-tools/github/credentials", (_req, res) => {
      res.status(status).json({ status });
    });

    await request(app)
      .post("/runtime-tools/github/credentials")
      .set("X-Paperclip-Github-Capability", capability)
      .send({})
      .expect(status);

    const output = chunks.join("");
    expect(output).not.toContain(capability);
    const log = JSON.parse(output.trim());
    expect(log.req.headers["x-paperclip-github-capability"]).toBe("[Redacted]");
    expect(log.req.url).toBe("/runtime-tools/github/credentials");
    expect(log.res.statusCode).toBe(status);
  });

  it.each([200, 403, 500])("redacts cloud credentials and assertions from HTTP %i logs", async (status) => {
    const headers = {
      "X-Paperclip-Cloud-Tenant-Token": "cloud-tenant-token-canary",
      "X-Paperclip-Cloud-Session-Id": "cloud-session-id-canary",
      "X-Paperclip-Cloud-Runtime-Identity": "cloud-runtime-identity-canary",
      "X-Paperclip-Cloud-Control": "cloud-control-canary",
    };
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.get("/api/companies", (_req, res, next) => {
      if (status === 403) {
        next(new HttpError(403, "Cloud tenant authentication required"));
        return;
      }
      if (status === 500) {
        next(new Error("Synthetic cloud request failure"));
        return;
      }
      res.status(status).json({ status });
    });
    app.use(errorHandler);

    const response = await request(app).get("/api/companies").set(headers).expect(status);
    if (status === 403) {
      expect(response.body).toEqual({ error: "Cloud tenant authentication required" });
    } else if (status === 500) {
      expect(response.body).toEqual({ error: "Internal server error" });
    }

    const output = chunks.join("");
    const log = JSON.parse(output.trim());
    for (const [header, secret] of Object.entries(headers)) {
      expect(output).not.toContain(secret);
      expect(log.req.headers[header.toLowerCase()]).toBe("[Redacted]");
    }
    expect(log.req.method).toBe("GET");
    expect(log.req.url).toBe("/api/companies");
    expect(log.res.statusCode).toBe(status);
    expect(log.level).toBe(status === 500 ? 50 : status === 403 ? 40 : 30);
    if (status === 500) {
      expect(log.errorContext.message).toBe("Synthetic cloud request failure");
      expect(log.err.message).toBe("Synthetic cloud request failure");
    }
  });

  it("drops OAuth callback query data from the message and structured request", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(createHttpLogger(testLogger));
    app.get("/api/tools/oauth/callback", (_req, res) => {
      res.status(400).json({ error: "callback rejected" });
    });

    const authorizationCode = "oauth-code-canary-61a88f";
    const providerProse = "provider-prose-canary-2087e2";
    const providerUriCanary = "provider-uri-canary-d91ac4";
    const response = await request(app)
      .get("/api/tools/oauth/callback")
      .query({
        code: authorizationCode,
        error_description: providerProse,
        error_uri: `https://provider.example/error?detail=${providerUriCanary}`,
      });

    expect(response.status).toBe(400);
    const output = chunks.join("");
    expect(output).not.toMatch(
      new RegExp(`${authorizationCode}|${providerProse}|${providerUriCanary}`),
    );

    const log = JSON.parse(output.trim()) as {
      msg: string;
      req: { method: string; url: string; query?: unknown };
      reqQuery?: unknown;
    };
    expect(log.msg).toBe("GET /api/tools/oauth/callback 400");
    expect(log.req).toMatchObject({
      method: "GET",
      url: "/api/tools/oauth/callback",
    });
    expect(log.req.query).toBeUndefined();
    expect(log.reqQuery).toBeUndefined();
  });

  it.each([400, 403, 409, 429, 500])("keeps tool-call arguments out of %i logs", async status => {
    const canaries = ["recipient-canary@example.com", "mail-body-canary", "doc-text-canary"];
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((_req, _res, next) => next(new HttpError(status, "Tool call failed")));
    app.use(errorHandler);
    const paths = [
      "/api/tool-gateway/tools/call",
      "/api/tool-gateway/gateways/gateway-1/mcp",
      "/mcp/gateways/public-gateway-1",
      "/mcp/native-runs/run-1",
      "/mcp/runtime-tools",
      "/mcp/runner",
      "/api/mcp/project-tools",
      "/api/issues/issue-1/mcp-app-views/view-1/tool-calls",
      "/api/tool-connections/connection-1/test-calls",
      "/API/Tool-Gateway/Tools/Call/",
    ];
    for (const path of paths) {
      const response = await request(app).post(path).send({
        toolName: "gmail.create_draft",
        parameters: { to: [canaries[0]], body: canaries[1] },
        params: { arguments: { text: canaries[2] } },
      });
      expect(response.status).toBe(status);
    }
    const output = chunks.join("");
    for (const canary of canaries) expect(output).not.toContain(canary);
    const logs = chunks.flatMap(chunk => chunk.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    expect(logs).toHaveLength(paths.length);
    for (const log of logs) expect(log.reqBody).toBe("[REDACTED]");
  });

  it("keeps request bodies on other failed routes", async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((_req, _res, next) => next(new HttpError(409, "Conflict")));
    app.use(errorHandler);
    await request(app).post("/api/tool-gateway/sessions").send({ agentId: "agent-1" });
    const log = JSON.parse(chunks.join("").trim()) as { reqBody: unknown };
    expect(log.reqBody).toEqual({ agentId: "agent-1" });
  });

  it("redacts failed secret payload values from structured request logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(testLogger));
    app.post("/api/companies/:companyId/secrets", (_req, res) => {
      res.status(422).json({ error: "validation failed" });
    });

    const response = await request(app)
      .post("/api/companies/company-1/secrets")
      .send({
        name: "OpenAI",
        value: "value-canary-4c845d",
        metadata: { token: "token-canary-902ffc" },
      });

    expect(response.status).toBe(422);
    const output = chunks.join("");
    expect(output).not.toMatch(/value-canary-4c845d|token-canary-902ffc/);

    const log = JSON.parse(output.trim()) as {
      reqBody: Record<string, unknown>;
    };
    expect(log.reqBody).toEqual({
      name: "OpenAI",
      value: "[REDACTED]",
      metadata: { token: "[REDACTED]" },
    });
  });

  it("redacts every credential from serialized chat setup 422 and 500 logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(testLogger));
    const routes = express.Router();
    routes.post("/chat-endpoints/:endpointId/setup", (req, res, next) => {
      const mode = req.header("x-test-mode");
      if (mode === "generic-500") {
        const error = new Error(
          `synthetic provider failure echoed ${req.body.credentials.botToken}`,
        );
        error.name = `SecretName-${req.body.credentials.signingSecret}`;
        next(error);
        return;
      }
      if (mode === "http-500") {
        next(
          new HttpError(
            500,
            `synthetic HTTP failure echoed ${req.body.credentials.webhookSecret}`,
            { credentials: req.body.credentials },
          ),
        );
        return;
      }
      next(
        new HttpError(
          422,
          `synthetic validation failure echoed ${req.body.credentials.privateKey}`,
          { credentials: req.body.credentials },
        ),
      );
    });
    routes.post(
      "/chat-endpoints/:endpointId/setup-secret",
      (req, _res, next) => {
        next(
          new Error(`synthetic rotation failure echoed ${req.body.bot_token}`),
        );
      },
    );
    app.use("/api", routes);
    app.use(errorHandler);

    const credentials = {
      botToken: "bot-token-canary-bf231a",
      signingSecret: "signing-secret-canary-0f861d",
      webhookSecret: "webhook-secret-canary-54c112",
      privateKey: "private-key-canary-26ec43",
      clientSecret: "client-secret-canary-944088",
      arbitraryFutureCredential: "future-credential-canary-5e6941",
    };
    const outsideEnvelope = {
      bot_token: "snake-bot-canary-512c31",
      signing_secret: "snake-signing-canary-efb11f",
      webhook_secret: "snake-webhook-canary-415b14",
      secret_token: "snake-secret-token-canary-3ba19f",
      app_secret: "snake-app-canary-fd29eb",
      application_secret: "snake-application-canary-42bc91",
    };
    const canaries = [
      ...Object.values(credentials),
      ...Object.values(outsideEnvelope),
    ];

    const validationResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const genericCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .set("x-test-mode", "generic-500")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const httpCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .set("x-test-mode", "http-500")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const setupSecretCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup-secret")
      .send({ bot_token: outsideEnvelope.bot_token });

    expect(validationResponse.status).toBe(422);
    expect(genericCrashResponse.status).toBe(500);
    expect(httpCrashResponse.status).toBe(500);
    expect(setupSecretCrashResponse.status).toBe(500);
    for (const response of [
      validationResponse,
      genericCrashResponse,
      httpCrashResponse,
      setupSecretCrashResponse,
    ]) {
      for (const canary of canaries) {
        expect(JSON.stringify(response.body)).not.toContain(canary);
      }
    }
    expect(validationResponse.body).toMatchObject({
      error: "synthetic validation failure echoed [REDACTED]",
      details: { credentials: "[REDACTED]" },
    });
    expect(httpCrashResponse.body).toEqual({ error: "Internal server error" });
    const output = chunks.join("");
    for (const canary of canaries) {
      expect(output).not.toContain(canary);
    }

    const logs = output
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)) as Array<{
      msg: string;
      res: { statusCode: number };
      req: { url: string };
      reqBody: Record<string, unknown>;
      errorContext?: Record<string, unknown>;
    }>;
    expect(logs).toHaveLength(4);
    const setupLogs = logs.filter((log) => log.req.url.endsWith("/setup"));
    expect(setupLogs).toHaveLength(3);
    for (const log of setupLogs) {
      expect(log.reqBody).toEqual({
        action: "configure",
        credentials: "[Redacted]",
        diagnostic: Object.fromEntries(
          Object.keys(outsideEnvelope).map((key) => [key, "[REDACTED]"]),
        ),
      });
    }
    const crashLogs = logs.filter((log) => log.res.statusCode === 500);
    expect(crashLogs).toHaveLength(3);
    for (const log of crashLogs) {
      expect(log.msg).toMatch(/ 500 — request failed$/);
      expect(log.errorContext).toEqual({ name: "Error" });
    }
    expect(
      logs.find((log) => log.req.url.endsWith("/setup-secret"))?.reqBody,
    ).toEqual({
      bot_token: "[REDACTED]",
    });
  });

  it.each([400, 500])(
    "redacts the complete probe credential container on HTTP %s",
    async (status) => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(express.json());
      app.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      app.post("/probe", (req, res) => {
        if (status === 500) {
          (res as any).__errorContext = {
            error: { message: "probe failed" },
            reqBody: req.body,
          };
        }
        res.status(status).json({ error: "probe failed" });
      });
      const keys = Object.keys(
        testAdapterEnvironmentSchema.shape.testCredentials.unwrap().shape,
      );
      const credentials = Object.fromEntries(
        [...keys, "UNKNOWN_PROVIDER_KEY"].map((key) => [key, `canary-${key}`]),
      );
      await request(app)
        .post("/probe")
        .send({
          adapterConfig: { model: "default" },
          testCredentials: credentials,
        });
      const output = chunks.join("");
      expect(output).not.toContain("canary-");
      expect(JSON.parse(output.trim()).reqBody).toEqual({
        adapterConfig: { model: "default" },
        testCredentials: "[REDACTED]",
      });
    },
  );

  it("redacts a credentialValues envelope at the serialization boundary", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);

    // No recursive redactor runs here on purpose: this exercises the path list
    // as the backstop it is documented to be. fast-redact's censor is
    // "[Redacted]" (pino's default), not redactSensitive's "[REDACTED]", so
    // assert the secret is gone rather than pinning the marker.
    logger.error(
      {
        errorContext: { name: "Error", message: "OAuth authorization expired." },
        reqBody: {
          galleryKey: "github",
          name: "GitHub",
          credentialValues: { "credentials.authorization": "github_pat_canary" },
        },
        reqParams: {},
      },
      "POST /api/companies/company-1/tools/apps/connect 502 — OAuth authorization expired.",
    );
    await new Promise((resolve) => setImmediate(resolve));

    const output = chunks.join("");
    expect(output).not.toContain("github_pat_canary");
    expect(output).toContain('"galleryKey":"github"');
  });
});

// SUP-25336 (RA F2): a refused close carries caller free text — the close
// comment, the structured doneTier probeEvidence, a recovery resolution note —
// that is not a sensitive key. A pasted credential in any of those fields must
// never reach the 4xx log line, while the surrounding prose stays diagnosable.
describe("HTTP logger redaction of credential-shaped free text (SUP-25336)", () => {
  const BEARER = "Bearer abcdef1234567890ABCDEFtoken";
  // paperclip:allow-security secret-literal: synthetic fixture, not a credential; the test asserts the logger strips it
  const GITHUB = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const OPENAI = "sk-live-9f8e7d6c5b4a39281706aBcDeF";
  const planted = (label: string) =>
    `${label}: ran curl -H 'Authorization: ${BEARER}' with ${GITHUB} and ${OPENAI}`;

  function captureApp(handler: express.RequestHandler) {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.patch("/api/issues/:id", handler);
    app.post("/api/issues/:id/comments", handler);
    app.post("/api/issues/:id/recovery-actions/resolve", handler);
    app.use(errorHandler);
    return { app, chunks };
  }

  function expectNoCredential(log: string) {
    expect(log).not.toContain("abcdef1234567890ABCDEFtoken");
    expect(log).not.toContain(GITHUB);
    expect(log).not.toContain(OPENAI);
  }

  it.each([
    ["PATCH", "/api/issues/SUP-1", { status: "done", comment: planted("comment"), doneTier: { tier: "tier2", probeEvidence: planted("probeEvidence") } }],
    ["POST", "/api/issues/SUP-1/comments", { body: planted("body"), doneTier: { tier: "tier2", probeEvidence: planted("probeEvidence") } }],
    ["POST", "/api/issues/SUP-1/recovery-actions/resolve", { outcome: "restored", sourceIssueStatus: "done", resolutionNote: planted("resolutionNote"), doneTier: { tier: "tier2", probeEvidence: planted("probeEvidence") } }],
  ])("masks credentials in the request body and refusal reason of a %s %s 422", async (method, path, body) => {
    const { app, chunks } = captureApp((req, _res, next) => {
      // A refusal reason that quotes the offending caller line, as the
      // done-tier evaluator's "Offending line" remedy does.
      next(new HttpError(422, `Offending line: "${String(req.body.comment ?? req.body.body ?? req.body.resolutionNote)}"`, {
        code: "done_transition_missing_tier_declaration",
      }));
    });
    const agent = request(app);
    const res = await (method === "PATCH" ? agent.patch(path) : agent.post(path)).send(body);
    expect(res.status).toBe(422);
    const log = chunks.join("");
    expect(log).toContain("probeEvidence: ran curl");
    expectNoCredential(log);
  });

  it("masks credentials in a 4xx body logged without an error context", async () => {
    const { app, chunks } = captureApp((_req, res) => {
      res.status(422).json({ error: "refused", code: "done_tier_dual_source_conflict" });
    });
    await request(app)
      .patch("/api/issues/SUP-1")
      .send({ status: "done", comment: planted("comment"), doneTier: { tier: "tier2", probeEvidence: planted("probeEvidence") } });
    const log = chunks.join("");
    expect(log).toContain("comment: ran curl");
    expectNoCredential(log);
  });

  it("leaves a non-conflict 4xx response body on a secret-sensitive route unchanged", async () => {
    const { app, chunks } = captureApp(() => undefined);
    app.post("/api/chat-endpoints/:id/setup", (_req, _res, next) => {
      next(new HttpError(422, `Provider rejected ${BEARER} for workspace`, { code: "setup_rejected", hint: `retry with ${OPENAI}` }));
    });
    app.use(errorHandler);
    const res = await request(app)
      .post("/api/chat-endpoints/ep-1/setup")
      .send({ label: "workspace" });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: `Provider rejected ${BEARER} for workspace`,
      code: "setup_rejected",
      details: { code: "setup_rejected", hint: `retry with ${OPENAI}` },
    });
    expectNoCredential(chunks.join(""));
  });
});

describe("HTTP error logging of hostile details", () => {
  const secret = `pcgt_ABCDEF12-ABCD-4ABC-8DEF-ABCDEF123456.${"Z".repeat(43)}`;
  const fail = () => { throw new Error(secret); };
  const wholeError = (err: unknown) => expect(err).toBe("[REDACTED]");
  const keptError = (err: any) => {
    expect(err.message).toBe("tool failed");
    expect(err.stack).toContain("tool failed");
    expect(err.status).toBe(502);
  };
  const replacedData = (err: any) => {
    keptError(err);
    expect(err.details).toEqual({ data: "[REDACTED]" });
  };
  it.each([
    ["3000-level data", () => {
      let detail: unknown = secret;
      for (let index = 0; index < 3000; index++) detail = { nested: detail };
      return detail;
    }, (err: any) => {
      keptError(err);
      let detail = err.details.data;
      while (typeof detail === "object") detail = detail.nested;
      expect(detail).toBe("[REDACTED]");
    }],
    ["throwing getter", () => Object.defineProperty({}, "detail", { enumerable: true, get: fail }), wholeError],
    ["throwing Proxy ownKeys", () => new Proxy({}, { ownKeys: fail }), wholeError],
    ["throwing toJSON", () => ({ toJSON: fail }), wholeError],
    ["throwing toJSON getter", () => Object.defineProperty({}, "toJSON", { get: fail }), wholeError],
    ["oversized array", () => Array.from({ length: 4096 }, () => secret), replacedData],
    ["oversized object", () => Object.fromEntries(Array.from({ length: 4096 }, (_, index) => [String(index), secret])), replacedData],
    ["oversized text", () => `${"a".repeat(64 * 1024)}${secret}`, replacedData],
  ] as const)("keeps serving requests after logging %s", async (_label, details, expectError) => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    // Exercise the generic error serializer; tool-call routes intentionally log
    // only a fixed error marker and bypass hostile error details entirely.
    app.post("/api/diagnostic-error", (_req, res) => {
      Object.assign(res, { err: new HttpError(502, "tool failed", { data: details() }) });
      res.status(502).json({ error: "tool failed" });
    });
    app.get("/health", (_req, res) => res.json({ ok: true }));
    const server = createServer(app);
    try {
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      expect((await request(server).post("/api/diagnostic-error")).status).toBe(502);
      const health = await request(server).get("/health");
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ ok: true });
      const output = chunks.join("");
      const logs = output.trim().split("\n").map((line) => JSON.parse(line));
      expect(logs[0].res.statusCode).toBe(502);
      expectError(logs[0].err);
      expect(logs[1].res.statusCode).toBe(200);
      expect(output.includes(secret)).toBe(false);
      expect(output.includes("Z".repeat(43))).toBe(false);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("does not mutate the source error when logging its scrubbed details", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const error = Object.assign(new Error(`tool failed ${secret}`), {
      details: { note: secret, nested: [{ echo: secret, safe: "keep" }] },
    });
    // Include the non-enumerable Error diagnostics as well as all custom fields.
    const before = structuredClone({
      ...error, name: error.name, message: error.message, stack: error.stack,
    });

    createHttpLogger(pino(stream)).logger.error({ err: error }, "tool failed");
    const { err } = JSON.parse(chunks.join("").trim());

    expect({
      ...error, name: error.name, message: error.message, stack: error.stack,
    }).toStrictEqual(before);
    expect(err.details).toEqual({
      note: "[REDACTED:secret]",
      nested: [{ echo: "[REDACTED:secret]", safe: "keep" }],
    });
    expect(chunks.join("")).not.toContain(secret);
  });

  it.each(["pcgt", "pcgw"])("scrubs a %s credential in a string err field", (prefix) => {
    const token = `${prefix}_ABCDEF12-ABCD-4ABC-8DEF-ABCDEF123456.${"Z".repeat(43)}`;
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });

    createHttpLogger(pino(stream)).logger.error({ err: `tool failed ${token}` }, "tool failed");

    expect(JSON.parse(chunks.join("").trim()).err).toBe("tool failed [REDACTED:secret]");
    expect(chunks.join("")).not.toContain(token);
  });

  it("keeps the type, message and stack of an error carrying a 25 KB bound parameter", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const bound = "b".repeat(25 * 1024);
    const error = Object.assign(new Error(`query failed ${secret} params: ${bound}`), {
      params: [bound, bound, bound],
      code: "22001",
    });
    createHttpLogger(pino(stream)).logger.error({ err: error }, "query failed");
    const { err } = JSON.parse(chunks.join("").trim());
    expect(err.type).toBe("Error");
    expect(err.message).toBe(`query failed [REDACTED:secret] params: ${bound}`);
    expect(err.stack).toContain(`query failed [REDACTED:secret] params: ${bound}`);
    expect(err.params).toEqual([bound, bound, "[REDACTED]"]);
    expect(err.code).toBe("22001");
    expect(chunks.join("")).not.toContain(secret);
  });

  it("truncates an oversized message after masking it", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    createHttpLogger(pino(stream)).logger.error(
      { err: new Error(`${secret} ${"m".repeat(80 * 1024)}`) },
      "oversized message",
    );
    const { err } = JSON.parse(chunks.join("").trim());
    expect(err.type).toBe("Error");
    expect(err.message.startsWith("[REDACTED:secret] mmm")).toBe(true);
    expect(err.message.endsWith("...[truncated]")).toBe(true);
    expect(err.message.length).toBeLessThan(65 * 1024);
    expect(chunks.join("")).not.toContain(secret);
  });
});
