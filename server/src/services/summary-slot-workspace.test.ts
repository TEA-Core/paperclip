import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { summaryNonGitRoot } from "./summary-non-git-path.js";
import { provisionNonGitSummaryDirectory } from "./summary-slot-workspace.js";

describe("non-git summary workspace provisioning", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
  });

  it.each([false, true])("rejects a symlinked company namespace (unique=%s)", async (unique) => {
    const companyId = randomUUID();
    const companyCwd = path.join(summaryNonGitRoot(), companyId);
    const outside = await mkdtemp(path.join(os.tmpdir(), "paperclip-summary-outside-"));
    cleanup.push(companyCwd, outside);
    await mkdir(summaryNonGitRoot(), { recursive: true });
    await symlink(outside, companyCwd, "dir");

    await expect(provisionNonGitSummaryDirectory(companyId, randomUUID(), { unique })).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
    await expect(readdir(outside)).resolves.toEqual([]);
  });
});
