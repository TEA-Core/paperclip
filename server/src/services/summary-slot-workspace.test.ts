import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRealSummaryNonGitWorkspacePath, summaryNonGitRoot } from "./summary-non-git-path.js";
import { provisionNonGitSummaryDirectory, restoreArchivedProjectSummaryWorkspace } from "./summary-slot-workspace.js";

const { lifecycleLockMock } = vi.hoisted(() => ({ lifecycleLockMock: vi.fn() }));
vi.mock("./execution-workspace-lifecycle-lock.js", () => ({
  withExecutionWorkspaceLifecycleLock: lifecycleLockMock,
}));

const itUnix = typeof process.getuid === "function" ? it : it.skip;

describe("non-git summary workspace provisioning", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    lifecycleLockMock.mockReset();
    await Promise.all(cleanup.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
  });

  async function useIsolatedSummaryTemp() {
    const temp = await mkdtemp(path.join(os.tmpdir(), "paperclip-summary-test-"));
    cleanup.push(temp);
    vi.stubEnv("TMPDIR", temp);
  }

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

  it("rejects a company path whose immediate parent escapes the summary root", async () => {
    await useIsolatedSummaryTemp();
    const companyId = path.join("..", `escape-${randomUUID()}`);
    const escapedCompanyCwd = path.join(summaryNonGitRoot(), companyId);

    await expect(provisionNonGitSummaryDirectory(companyId, randomUUID())).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
    await expect(stat(escapedCompanyCwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  itUnix("rejects a namespace whose owner differs from the server uid", async () => {
    await useIsolatedSummaryTemp();
    const companyId = randomUUID();
    const companyCwd = path.join(summaryNonGitRoot(), companyId);
    await mkdir(companyCwd, { recursive: true, mode: 0o700 });
    const currentUid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(currentUid + 1);

    await expect(provisionNonGitSummaryDirectory(companyId, randomUUID())).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
  });

  it("creates a missing summary root with private permissions", async () => {
    await useIsolatedSummaryTemp();
    const previousUmask = process.umask(0o022);
    try {
      await provisionNonGitSummaryDirectory(randomUUID(), randomUUID());
      expect((await stat(summaryNonGitRoot())).mode & 0o777).toBe(0o700);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("does not accept an active winner whose restored directory is missing", async () => {
    await useIsolatedSummaryTemp();
    const companyId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const missingCwd = path.join(summaryNonGitRoot(), companyId, issueId);
    await mkdir(path.dirname(missingCwd), { recursive: true, mode: 0o700 });
    lifecycleLockMock.mockRejectedValueOnce(new Error("workspace_source_scope_changed"));
    const db = {
      select(selection?: unknown) {
        const generationQuery = Boolean(selection && typeof selection === "object" && "id" in selection);
        const winner = { status: "active", sourceIssueId: issueId, cwd: missingCwd };
        const query = {
          from: () => query,
          where: () => query,
          limit: async () => generationQuery ? [{ id: issueId }] : [],
          then: (onFulfilled: (rows: unknown[]) => unknown, onRejected: (error: unknown) => unknown) =>
            Promise.resolve(generationQuery ? [] : [winner]).then(onFulfilled, onRejected),
        };
        return query;
      },
    } as unknown as Parameters<typeof restoreArchivedProjectSummaryWorkspace>[0];

    await expect(restoreArchivedProjectSummaryWorkspace(db, { companyId, issueId, workspaceId })).resolves.toBe(false);
  });
});
