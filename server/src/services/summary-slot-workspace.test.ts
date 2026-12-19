import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isRealSummaryNonGitWorkspacePath, summaryNonGitRoot } from "./summary-non-git-path.js";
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
    await chmod(summaryNonGitRoot(), 0o700);
    await symlink(outside, companyCwd, "dir");

    await expect(provisionNonGitSummaryDirectory(companyId, randomUUID(), { unique })).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it.each([false, true])("rejects a writable company namespace (unique=%s)", async (unique) => {
    const companyId = randomUUID();
    const companyCwd = path.join(summaryNonGitRoot(), companyId);
    cleanup.push(companyCwd);
    await mkdir(companyCwd, { recursive: true });
    await chmod(summaryNonGitRoot(), 0o700);
    await chmod(companyCwd, 0o777);

    await expect(provisionNonGitSummaryDirectory(companyId, randomUUID(), { unique })).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
  });

  it.each([false, true])("returns a trusted canonical workspace (unique=%s)", async (unique) => {
    const companyId = randomUUID();
    const companyCwd = path.join(summaryNonGitRoot(), companyId);
    cleanup.push(companyCwd);
    await mkdir(summaryNonGitRoot(), { recursive: true, mode: 0o700 });
    await chmod(summaryNonGitRoot(), 0o700);

    const cwd = await provisionNonGitSummaryDirectory(companyId, randomUUID(), { unique });

    await expect(isRealSummaryNonGitWorkspacePath(cwd)).resolves.toBe(true);
  });
});
