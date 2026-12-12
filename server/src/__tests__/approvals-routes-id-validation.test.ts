import { randomUUID } from "node:crypto";
import type express from "express";
import request from "supertest";
import { beforeAll, expect, it } from "vitest";
import { approvals } from "@paperclipai/db";
import { approvalRoutes } from "../routes/approvals.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("approval route id validation", () => {
  const pg = useEmbeddedPostgres("paperclip-approval-id-validation-");
  let app: express.Express;
  const approvalId = randomUUID();

  beforeAll(async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(pg.db, "Approval ID Validation");
    await pg.db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: {},
    });
    app = routeApp(pg.db, actor, approvalRoutes);
  });

  function approvalRequest(method: "get" | "post", id: string, suffix = "") {
    return request(app)[method](`/api/approvals/${encodeURIComponent(id)}${suffix}`);
  }

  it("rejects an eight-character approval ID with not-found", async () => {
    const response = await approvalRequest("get", "1234abcd");
    expect(response.status).toBe(404);
  });

  it("returns the exact not-found body for a malformed approval action", async () => {
    const response = await approvalRequest("post", "not-a-uuid", "/approve").send({});
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Approval not found" });
  });

  it("keeps a reserved path delimiter inside the approval ID", async () => {
    const response = await approvalRequest("get", "bad/id");
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Approval not found" });
  });

  for (const id of ["1234abcd", "not-a-uuid", ` ${approvalId} `, randomUUID()]) {
    it.each([
      ["get", ""],
      ["get", "/issues"],
      ["get", "/comments"],
      ["post", "/comments"],
      ["post", "/approve"],
      ["post", "/reject"],
      ["post", "/request-revision"],
      ["post", "/cancel"],
      ["post", "/resubmit"],
    ] as const)(`returns not-found for %s /approvals/${id}%s`, async (method, suffix) => {
      const response = await approvalRequest(method, id, suffix).send({});
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Approval not found" });
    });
  }

  it("still reads an accessible UUID approval", async () => {
    const response = await request(app).get(`/api/approvals/${approvalId}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: approvalId, status: "pending" });
  });
});
