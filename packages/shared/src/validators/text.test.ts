import { describe, expect, it } from "vitest";
import { addApprovalCommentSchema } from "./approval.js";
import {
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
} from "./document-annotation.js";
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
