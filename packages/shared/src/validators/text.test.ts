import { describe, expect, it } from "vitest";
import { addApprovalCommentSchema } from "./approval.js";
import {
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
} from "./document-annotation.js";
import {
  assignIssueDecisionEffectSchema,
  cancelIssueTreeDecisionEffectSchema,
  commentOnIssueDecisionEffectSchema,
  updateIssueStatusDecisionEffectSchema,
} from "./decision.js";
import { addIssueCommentSchema, updateIssueSchema } from "./issue.js";
import { NUL_BYTE_REJECTION_MESSAGE, commentBodyTextSchema, nulFreeTextSchema } from "./text.js";

const withNul = "before\u0000after";

function messages(result: { success: boolean; error?: { issues: Array<{ message: string }> } }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((issue) => issue.message) ?? [];
}

describe("comment body NUL byte rejection", () => {
  it("rejects a NUL byte with an actionable message on every comment body write schema", () => {
    const results = [
      addIssueCommentSchema.safeParse({ body: withNul }),
      updateIssueSchema.safeParse({ comment: withNul }),
      addApprovalCommentSchema.safeParse({ body: withNul }),
      createDocumentAnnotationCommentSchema.safeParse({ body: withNul }),
      createDocumentAnnotationThreadSchema.shape.body.safeParse(withNul),
    ];
    for (const result of results) {
      expect(messages(result)).toContain(NUL_BYTE_REJECTION_MESSAGE);
    }
  });

  it("rejects a NUL byte on every decision-effect comment field", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const base = { targetIssueId: id, staleness: "strict" as const };
    const results = [
      commentOnIssueDecisionEffectSchema.safeParse({ type: "comment_on_issue", ...base, bodyMarkdown: withNul }),
      updateIssueStatusDecisionEffectSchema.safeParse({ type: "update_issue_status", ...base, status: "done", comment: withNul }),
      assignIssueDecisionEffectSchema.safeParse({ type: "assign_issue", ...base, comment: withNul }),
      cancelIssueTreeDecisionEffectSchema.safeParse({ type: "cancel_issue_tree", ...base, reasonComment: withNul }),
    ];
    for (const result of results) {
      expect(messages(result)).toContain(NUL_BYTE_REJECTION_MESSAGE);
    }
    expect(
      assignIssueDecisionEffectSchema.parse({ type: "assign_issue", ...base, comment: "  ok  " }).comment,
    ).toBe("ok");
  });

  it("does not alter other characters in an accepted body", () => {
    const body = "  tab\t, emoji 😀, literal \\u0000 text, CR\r\nLF  ";
    expect(addIssueCommentSchema.parse({ body }).body).toBe(body);
    expect(commentBodyTextSchema.parse("a\\nb")).toBe("a\nb");
  });

  it("exposes a reusable string schema that keeps string checks chainable", () => {
    expect(nulFreeTextSchema.min(1).safeParse("ok").success).toBe(true);
    expect(nulFreeTextSchema.min(1).safeParse("").success).toBe(false);
    expect(nulFreeTextSchema.safeParse("\u0000").success).toBe(false);
  });
});
