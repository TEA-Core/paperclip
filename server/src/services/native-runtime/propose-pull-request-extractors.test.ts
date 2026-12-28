import { execFile } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { describe, expect, it } from "vitest";
import {
  createRemoteGitPatchExtractor,
  extractLocalWorkspaceGitPatch,
} from "./propose-pull-request-extractors.js";

const execFileAsync = promisify(execFile);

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
 * Builds a fixture where a same-size worktree edit shares its mtime second
 * with the staged index entry. Git's racy-clean check only re-hashes such a
 * file when the index it reads is no newer than the entry, so copying the
 * index without its timestamp hides the edit once the copy lands in a later
 * second. Every timestamp here is pinned (whole seconds) and the clock is
 * advanced past the pinned second before extraction, so the outcome does not
 * depend on winning a timing race. Git also compares ctime, which cannot be
 * pinned and would otherwise make the red side depend on a second boundary;
 * the fixture disables ctime trust so only the mtime/size path under test
 * decides. That matches the production race, where the edit lands in the
 * same second as the index write and ctime agrees.
 */
async function createRacySameSizeFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-index-race-"));
  const git = (args: string[]) => execFileAsync("git", args, { cwd: dir, env: gitEnv(dir) });
  await git(["init", "-b", "main"]);
  await git(["config", "core.trustctime", "false"]);
  const filePath = path.join(dir, "answer.txt");
  const before = "export const answer = 41;\n";
  const after = "export const answer = 42;\n";
  expect(before.length).toBe(after.length);

  const pinnedSecond = Math.floor(Date.now() / 1000);
  await writeFile(filePath, before);
  await utimes(filePath, pinnedSecond, pinnedSecond);
  await git(["add", "."]);
  await git(["commit", "-m", "initial commit"]);
  const baseSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  // Keep the index mtime in the same second as the staged entry, mirroring
  // an index written alongside the staged file (git records the index mtime
  // from the index file itself when deciding what is racily clean).
  await utimes(path.join(dir, ".git", "index"), pinnedSecond, pinnedSecond);
  await writeFile(filePath, after);
  await utimes(filePath, pinnedSecond, pinnedSecond);
  // A fresh index copy must land strictly after the pinned second for the
  // racy entry to look clean. This needs a genuine delay: git compares real
  // filesystem mtimes, so fake timers cannot substitute; the sleep only
  // guarantees elapsed time and never guesses at an awaited condition.
  const waitMs = (pinnedSecond + 1) * 1000 + 50 - Date.now();
  if (waitMs > 0) {
    // Executor form: the server tsconfig lib predates Promise.withResolvers.
    // test-budget:allow-sleep: real filesystem mtimes must pass the pinned index second.
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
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

describe("propose-pull-request index timestamp handling", () => {
  it(
    "local extractor detects a same-size edit in the index timestamp race",
    async () => {
      const { dir, baseSha } = await createRacySameSizeFixture();
      try {
        const result = await extractLocalWorkspaceGitPatch({ workspaceRoot: dir });
        expect(result.baseSha).toBe(baseSha);
        expect(result.files.map((file) => file.path)).toEqual(["answer.txt"]);
        expect(result.patch).toContain("answer = 42;");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "remote shell extractor detects a same-size edit in the index timestamp race",
    async () => {
      const { dir, baseSha } = await createRacySameSizeFixture();
      try {
        const extract = createRemoteGitPatchExtractor(dir, localShellRunner());
        const result = await extract({});
        expect(result.baseSha).toBe(baseSha);
        expect(result.files.map((file) => file.path)).toEqual(["answer.txt"]);
        expect(result.patch).toContain("answer = 42;");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
