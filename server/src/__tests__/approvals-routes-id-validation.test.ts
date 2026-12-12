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
      const response = await request(app)[method](`/api/approvals/${encodeURIComponent(id)}${suffix}`).send({});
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
