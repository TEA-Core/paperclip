import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type * as FsPromises from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  createRemoteGitPatchExtractor,
  extractLocalWorkspaceGitPatch,
  type ExtractedWorkspaceGitPatch,
} from "./propose-pull-request-extractors.js";

const execFileAsync = promisify(execFile);

// Controls the fs/promises utimes seen by the extractor under test. The
// fixture always builds in passthrough mode; individual rows switch the mode
// around the extraction call only.
const utimesControl = vi.hoisted(() => ({
  mode: "passthrough" as "passthrough" | "delay" | "throw",
  delayMs: 400,
  lastPath: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    utimes: async (...args: Parameters<typeof actual.utimes>) => {
      utimesControl.lastPath = String(args[0]);
      if (utimesControl.mode === "delay") {
        await new Promise<void>((resolve) => setTimeout(resolve, utimesControl.delayMs));
      }
      if (utimesControl.mode === "throw") {
        throw Object.assign(new Error("EPERM: operation not permitted, utimes"), {
          code: "EPERM",
        });
      }
      return actual.utimes(...args);
    },
  };
});

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

/**
 * Builds a fixture where same-size worktree edits share their mtime second
 * with the staged index entries, at a fractional second that rounds up at
 * millisecond precision (.9999). Git's racy-clean check only re-hashes such
 * files when the index it reads matches the entry second, so a copy that
 * rounds the timestamp up hides the edit. The index and file atimes are
 * pinned independently newer, so atime can never stand in for mtime. One
 * tracked file is also git-ignored: without the copied index, staging starts
 * from an empty index where the ignored file looks untracked and is skipped,
 * so the patch presents it as deleted. That ignored file and the index
 * itself are mode 0444, so the copy guard must test readability, not
 * writability. The clock is advanced past the pinned second before
 * extraction, and the index ctime is refreshed there too, so the outcome
 * does not depend on winning a timing race. Git also compares ctime, which
 * cannot be pinned; the fixture disables ctime trust so only the mtime/size
 * path under test decides. That matches the production race, where the edit
 * lands in the same second as the index write and ctime agrees.
 */
async function createRacySameSizeFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-index-race-"));
  const git = (args: string[]) => execFileAsync("git", args, { cwd: dir, env: gitEnv(dir) });
  await git(["init", "-b", "main"]);
  await git(["config", "core.trustctime", "false"]);
  const answerPath = path.join(dir, "answer.txt");
  const ignoredPath = path.join(dir, "ignored.txt");
  const indexPath = path.join(dir, ".git", "index");
  const before = "export const answer = 41;\n";
  const after = "export const answer = 42;\n";
  const ignoredBefore = "export const ignored = 41;\n";
  const ignoredAfter = "export const ignored = 42;\n";
  expect(before.length).toBe(after.length);
  expect(ignoredBefore.length).toBe(ignoredAfter.length);
  await writeFile(answerPath, before);
  await writeFile(ignoredPath, ignoredBefore);
  await writeFile(path.join(dir, ".gitignore"), "ignored.txt\n");

  const pinnedSecond = Math.floor(Date.now() / 1000);
  const frac = pinnedSecond + 0.9999;
  const later = pinnedSecond + 60;
  await utimes(answerPath, later, frac);
  await utimes(ignoredPath, later, frac);
  await git(["add", "-A"]);
  await git(["add", "-f", "ignored.txt"]);
  await git(["commit", "-m", "initial commit"]);
  const baseSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  // Keep the index mtime in the same second as the staged entries,
  // mirroring an index written alongside the staged files (git records the
  // index mtime from the index file itself when deciding what is racily
  // clean).
  await utimes(indexPath, later, frac);
  await writeFile(answerPath, after);
  await writeFile(ignoredPath, ignoredAfter);
  await utimes(answerPath, later, frac);
  await utimes(ignoredPath, later, frac);
  await chmod(ignoredPath, 0o444);
  await chmod(indexPath, 0o444);
  // A fresh index copy must land strictly after the pinned second for the
  // racy entries to look clean. This needs a genuine delay: git compares real
  // filesystem mtimes, so fake timers cannot substitute; the sleep only
  // guarantees elapsed time and never guesses at an awaited condition.
  const waitMs = (pinnedSecond + 1) * 1000 + 50 - Date.now();
  if (waitMs > 0) {
    // Executor form: the server tsconfig lib predates Promise.withResolvers.
    // test-budget:allow-sleep: real filesystem mtimes must pass the pinned index second.
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  // Refresh the index ctime past the pinned second while keeping its mtime,
  // so a copied mtime taken from ctime is detectably wrong.
  await utimes(indexPath, later + 60, frac);
  return { dir, baseSha };
}

function localShellRunner(): Pick<CommandManagedRuntimeRunner, "execute"> {
  return {
    execute: async (input) => {
      try {
        const { stdout, stderr } = await execFileAsync(input.command, input.args ?? [], {
          timeout: input.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        });
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout,
          stderr,
          pid: null,
          startedAt: new Date().toISOString(),
        };
      } catch (error) {
        const failure = error as {
          code?: number | null;
          stdout?: string;
          stderr?: string;
          signal?: string | null;
        };
        return {
          exitCode: typeof failure.code === "number" ? failure.code : 1,
          signal: failure.signal ?? null,
          timedOut: false,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? "",
          pid: null,
          startedAt: new Date().toISOString(),
        };
      }
    },
  };
}

function sortedFileRows(result: ExtractedWorkspaceGitPatch) {
  return result.files
    .map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      mode: file.mode,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

const EXPECTED_ROWS = [
  { path: "answer.txt", additions: 1, deletions: 1, mode: "100644" },
  { path: "ignored.txt", additions: 1, deletions: 1, mode: "100644" },
];

describe("propose-pull-request index timestamp handling", () => {
  it(
    "local extractor detects fractional same-size edits with an independent newer atime",
    async () => {
      const { dir, baseSha } = await createRacySameSizeFixture();
      try {
        const result = await extractLocalWorkspaceGitPatch({ workspaceRoot: dir });
        expect(result.baseSha).toBe(baseSha);
        expect(sortedFileRows(result)).toEqual(EXPECTED_ROWS);
        expect(result.patch).toContain("answer = 42;");
        expect(result.patch).toContain("ignored = 42;");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "remote shell extractor detects fractional same-size edits with an independent newer atime",
    async () => {
      const { dir, baseSha } = await createRacySameSizeFixture();
      try {
        const extract = createRemoteGitPatchExtractor(dir, localShellRunner());
        const result = await extract({});
        expect(result.baseSha).toBe(baseSha);
        expect(sortedFileRows(result)).toEqual(EXPECTED_ROWS);
        expect(result.patch).toContain("answer = 42;");
        expect(result.patch).toContain("ignored = 42;");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "local extractor waits for the index timestamp write before staging",
    async () => {
      const { dir, baseSha } = await createRacySameSizeFixture();
      utimesControl.mode = "delay";
      try {
        const result = await extractLocalWorkspaceGitPatch({ workspaceRoot: dir });
        expect(result.baseSha).toBe(baseSha);
        expect(sortedFileRows(result)).toEqual(EXPECTED_ROWS);
      } finally {
        utimesControl.mode = "passthrough";
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "local extractor fails instead of staging when the index timestamp cannot be set",
    async () => {
      const { dir } = await createRacySameSizeFixture();
      utimesControl.mode = "throw";
      utimesControl.lastPath = null;
      try {
        await expect(extractLocalWorkspaceGitPatch({ workspaceRoot: dir })).rejects.toThrow(
          /timestamp/,
        );
        // The failing timestamp write must not leave its temporary index
        // behind: the extractor's finally removes the whole directory.
        const tmpIndexPath = utimesControl.lastPath;
        if (tmpIndexPath === null) {
          throw new Error("expected the extractor to attempt the timestamp write");
        }
        await expect(stat(path.dirname(tmpIndexPath))).rejects.toThrow();
      } finally {
        utimesControl.mode = "passthrough";
        utimesControl.lastPath = null;
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
