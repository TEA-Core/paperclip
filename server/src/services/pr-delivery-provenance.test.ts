import { describe, expect, it } from "vitest";
import { trustedMergedDelivery } from "./pr-delivery-provenance.js";

const issue = { id: "issue-1", companyId: "company-1" };
const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const facts = { repository: "TEA-Core/paperclip", prNumber: 42, headRef: "issue-branch", mergeCommitSha: sha, mergedAt: "2026-11-04T00:00:00Z" };
const stamp = { actor: "pr-delivery", companyId: issue.companyId, issueId: issue.id, host: "github.com", ...facts };

describe("issue-bound merged delivery proof", () => {
  it("accepts an independently verified issue-bound merge and a short citation of it", () => {
    expect(trustedMergedDelivery({ ...facts, serverProvenance: stamp }, issue, sha)).not.toBeNull();
    expect(trustedMergedDelivery({ ...facts, serverProvenance: stamp }, issue, sha.slice(0, 12))).not.toBeNull();
  });
  it.each([
    ["actor", "agent"], ["companyId", "other-company"], ["issueId", "other-issue"],
    ["host", ""], ["repository", "other-org/paperclip"], ["prNumber", 43],
    ["headRef", "other-branch"], ["mergeCommitSha", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
    ["mergedAt", "2026-11-05T00:00:00Z"],
  ])("rejects an unbound %s", (field, value) => {
    expect(trustedMergedDelivery({ ...facts, serverProvenance: { ...stamp, [field]: value } }, issue, sha)).toBeNull();
  });
  it.each([
    ["prNumber", undefined], ["prNumber", 42.5], ["mergeCommitSha", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
    ["mergeCommitSha", undefined], ["mergedAt", ""], ["mergedAt", undefined],
    ["headRef", undefined], ["repository", "https://github.com/TEA-Core/paperclip"],
  ])("rejects inconsistent work-product %s=%s", (field, value) => {
    expect(trustedMergedDelivery({ ...facts, [field]: value, serverProvenance: stamp }, issue, sha)).toBeNull();
  });
  it.each([undefined, null, [], "pr-delivery", {}])("rejects a malformed or missing server stamp %s", (serverProvenance) => {
    expect(trustedMergedDelivery({ ...facts, serverProvenance }, issue, sha)).toBeNull();
  });
  it("rejects a coherent merge belonging to a different declared commit", () => {
    const other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect(trustedMergedDelivery({
      ...facts, mergeCommitSha: other, serverProvenance: { ...stamp, mergeCommitSha: other },
    }, issue, sha)).toBeNull();
  });
  it("rejects a matching but truncated merge fact", () => {
    const mergeCommitSha = sha.slice(0, 12);
    expect(trustedMergedDelivery({ ...facts, mergeCommitSha, serverProvenance: { ...stamp, mergeCommitSha } }, issue, mergeCommitSha)).toBeNull();
  });
});
