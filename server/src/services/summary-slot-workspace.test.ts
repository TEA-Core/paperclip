import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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
    syncBuiltinESMExports();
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

  function winnerDb(issueId: string, cwd: string) {
    return {
      select(selection?: unknown) {
        const generationQuery = Boolean(selection && typeof selection === "object" && "id" in selection);
        const winner = { status: "active", sourceIssueId: issueId, cwd };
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
  }

  async function expectInvalidCompany(companyId: string, issueId: string = randomUUID(), unique = false) {
    await expect(provisionNonGitSummaryDirectory(companyId, issueId, { unique })).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
  }

  const isolationMatrix: ReadonlyArray<{ id: string; run: () => Promise<void> }> = [
    {
      id: "P07 trusted canonical non-unique",
      run: async () => {
        const cwd = await provisionNonGitSummaryDirectory(randomUUID(), randomUUID());
        await expect(isRealSummaryNonGitWorkspacePath(cwd)).resolves.toBe(true);
      },
    },
    {
      id: "P15 trusted canonical unique",
      run: async () => {
        const cwd = await provisionNonGitSummaryDirectory(randomUUID(), randomUUID(), { unique: true });
        await expect(isRealSummaryNonGitWorkspacePath(cwd)).resolves.toBe(true);
      },
    },
    ...[false, true].map((unique) => ({
      id: `P08 writable company unique=${unique}`,
      run: async () => {
        const companyId = randomUUID();
        const companyCwd = path.join(summaryNonGitRoot(), companyId);
        await mkdir(companyCwd, { recursive: true, mode: 0o700 });
        await chmod(summaryNonGitRoot(), 0o700);
        await chmod(companyCwd, 0o777);
        await expectInvalidCompany(companyId, randomUUID(), unique);
      },
    })),
    {
      id: "P09 real 0750 company refusal",
      run: async () => {
        const companyId = randomUUID();
        const companyCwd = path.join(summaryNonGitRoot(), companyId);
        await mkdir(companyCwd, { recursive: true, mode: 0o700 });
        await chmod(summaryNonGitRoot(), 0o700);
        await chmod(companyCwd, 0o750);
        await expectInvalidCompany(companyId);
      },
    },
    {
      id: "P01 company-parent containment",
      run: async () => {
        const companyId = path.join("..", `escape-${randomUUID()}`);
        const escapedCompanyCwd = path.join(summaryNonGitRoot(), companyId);
        await expectInvalidCompany(companyId);
        await expect(stat(escapedCompanyCwd)).rejects.toMatchObject({ code: "ENOENT" });
      },
    },
    {
      id: "P05 issue-parent side effect",
      run: async () => {
        const companyId = randomUUID();
        const issueId = path.join("..", `escape-${randomUUID()}`);
        await mkdir(path.join(summaryNonGitRoot(), companyId), { recursive: true, mode: 0o700 });
        const escapedIssueCwd = path.join(summaryNonGitRoot(), companyId, issueId);
        await expectInvalidCompany(companyId, issueId);
        await expect(stat(escapedIssueCwd)).rejects.toMatchObject({ code: "ENOENT" });
      },
    },
    {
      id: "P06 final canonical containment",
      run: async () => {
        const outside = await mkdtemp(path.join(os.tmpdir(), "paperclip-summary-outside-"));
        cleanup.push(outside);
        vi.spyOn(fs, "mkdtemp").mockResolvedValueOnce(outside);
        syncBuiltinESMExports();
        await expect(provisionNonGitSummaryDirectory(randomUUID(), randomUUID(), { unique: true })).rejects.toMatchObject({
          status: 422,
          details: { code: "summary_workspace_git_cwd" },
        });
        await expect(readdir(outside)).resolves.toEqual([]);
      },
    },
    {
      id: "P14 regular-file issue refusal",
      run: async () => {
        const companyId = randomUUID();
        const issueId = randomUUID();
        const companyCwd = path.join(summaryNonGitRoot(), companyId);
        const issueCwd = path.join(companyCwd, issueId);
        await mkdir(companyCwd, { recursive: true, mode: 0o700 });
        await writeFile(issueCwd, "not a directory", { mode: 0o700 });
        await chmod(issueCwd, 0o700);
        await expectInvalidCompany(companyId, issueId);
      },
    },
    {
      id: "P02 UID owner mismatch",
      run: async () => {
        const companyId = randomUUID();
        const companyCwd = path.join(summaryNonGitRoot(), companyId);
        await mkdir(companyCwd, { recursive: true, mode: 0o700 });
        const currentUid = process.getuid!();
        vi.spyOn(process, "getuid").mockReturnValue(currentUid + 1);
        await expectInvalidCompany(companyId);
      },
    },
    {
      id: "P03 missing root 0700",
      run: async () => {
        const previousUmask = process.umask(0o022);
        try {
          await provisionNonGitSummaryDirectory(randomUUID(), randomUUID());
          expect((await stat(summaryNonGitRoot())).mode & 0o777).toBe(0o700);
        } finally {
          process.umask(previousUmask);
        }
      },
    },
    ...["missing", "regular-file"].map((kind) => ({
      id: `P04 ${kind} winner refusal`,
      run: async () => {
        const companyId = randomUUID();
        const issueId = randomUUID();
        const workspaceId = randomUUID();
        const winnerCwd = path.join(summaryNonGitRoot(), companyId, issueId);
        await mkdir(path.dirname(winnerCwd), { recursive: true, mode: 0o700 });
        if (kind === "regular-file") {
          await writeFile(winnerCwd, "not a directory", { mode: 0o700 });
          await chmod(winnerCwd, 0o700);
        }
        lifecycleLockMock.mockRejectedValueOnce(new Error("workspace_source_scope_changed"));
        await expect(restoreArchivedProjectSummaryWorkspace(
          winnerDb(issueId, winnerCwd),
          { companyId, issueId, workspaceId },
        )).resolves.toBe(false);
      },
    })),
    {
      id: "P16 existing winner accepted",
      run: async () => {
        const companyId = randomUUID();
        const issueId = randomUUID();
        const workspaceId = randomUUID();
        const winnerCwd = path.join(summaryNonGitRoot(), companyId, issueId);
        await mkdir(winnerCwd, { recursive: true, mode: 0o700 });
        lifecycleLockMock.mockRejectedValueOnce(new Error("workspace_source_scope_changed"));
        await expect(restoreArchivedProjectSummaryWorkspace(
          winnerDb(issueId, winnerCwd),
          { companyId, issueId, workspaceId },
        )).resolves.toBe(true);
      },
    },
  ];

  itUnix.each(isolationMatrix)("structural isolation: $id", async ({ run }) => {
    await useIsolatedSummaryTemp();
    await run();
  });

  itUnix("refuses an existing 0750 summary root", async () => {
    await useIsolatedSummaryTemp();
    await mkdir(summaryNonGitRoot(), { recursive: true, mode: 0o700 });
    await chmod(summaryNonGitRoot(), 0o750);
    await expectInvalidCompany(randomUUID());
  });

  itUnix("refuses an injected 0750 unique directory", async () => {
    await useIsolatedSummaryTemp();
    const companyId = randomUUID();
    const issueId = randomUUID();
    const companyCwd = path.join(summaryNonGitRoot(), companyId);
    await mkdir(companyCwd, { recursive: true, mode: 0o700 });
    await chmod(summaryNonGitRoot(), 0o700);
    const injected = await mkdtemp(path.join(companyCwd, `${issueId}-`));
    await chmod(injected, 0o750);
    vi.spyOn(fs, "mkdtemp").mockResolvedValueOnce(injected);
    syncBuiltinESMExports();
    await expect(provisionNonGitSummaryDirectory(companyId, issueId, { unique: true })).rejects.toMatchObject({
      status: 422,
      details: { code: "summary_workspace_invalid_cwd" },
    });
  });
});
