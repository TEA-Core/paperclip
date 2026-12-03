import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundedStateFileError,
  isSameFileIdentity,
  readBoundedStateFile,
  resolveWorktreeStateRoot,
  STATE_FILE_MAX_BYTES,
  writeStateFileAtomic,
} from "./bounded-state-file.js";

/** Local malformed inputs must fail within the startup budget. */
const STARTUP_BUDGET_MS = 2_000;
const moduleUrl = new URL("./bounded-state-file.ts", import.meta.url).href;
const temporaryRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Permission refusals cannot be observed as root, which bypasses them. */
const runsAsRoot = typeof process.geteuid === "function" && process.geteuid() === 0;

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-bounded-state-")));
  temporaryRoots.push(root);
  return root;
}

/**
 * A worktree with no state directory yet next to another instance's state
 * directory, which holds a manifest with random contents.
 */
function worktreeBesideOtherInstance() {
  const root = makeRoot();
  const otherState = path.join(root, "other-instance", ".paperclip");
  fs.mkdirSync(otherState, { recursive: true });
  const otherContents = randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(otherState, "seed-manifest.json"), otherContents);
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(worktree);
  return { root, worktree, otherState, otherContents };
}

function refusalCode(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(BoundedStateFileError);
    return (error as BoundedStateFileError).code;
  }
  throw new Error("expected the read to be refused");
}

/**
 * Runs a read in a separate Node process (loading the module through Node's
 * type stripping). A blocking open would hang this worker's event loop, so the
 * child is the only way for a regression to fail the test instead of wedging
 * the suite. The child must exit on its own, well inside the startup budget.
 */
function readInChild(body: string): { stdout: string; elapsedMs: number } {
  const started = performance.now();
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import * as m from ${JSON.stringify(moduleUrl)};\n${body}`],
    { encoding: "utf8", timeout: 20_000 },
  );
  const elapsedMs = performance.now() - started;
  expect(result.signal, "the read was killed instead of finishing").toBeNull();
  expect(result.status, result.stderr).toBe(0);
  return { stdout: result.stdout.trim(), elapsedMs };
}

describe("readBoundedStateFile", () => {
  it("reads a regular file and reports a missing one as absent", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    expect(readBoundedStateFile(filePath, { trustedRoot: root })).toBeNull();
    expect(readBoundedStateFile(path.join(root, "missing-dir", "seed-manifest.json"), { trustedRoot: root })).toBeNull();
    expect(readBoundedStateFile(path.join(root, "missing-root", "seed-manifest.json"), {
      trustedRoot: path.join(root, "missing-root"),
    })).toBeNull();

    const contents = randomBytes(32).toString("hex");
    fs.writeFileSync(filePath, contents);
    expect(readBoundedStateFile(filePath, { trustedRoot: root })?.toString("utf8")).toBe(contents);

    fs.writeFileSync(filePath, "");
    expect(readBoundedStateFile(filePath, { trustedRoot: root })?.length).toBe(0);
  });

  it("reads exactly the size limit and refuses one byte more", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    fs.writeFileSync(filePath, Buffer.alloc(STATE_FILE_MAX_BYTES, 0x20));
    expect(readBoundedStateFile(filePath, { trustedRoot: root })?.length).toBe(STATE_FILE_MAX_BYTES);

    fs.writeFileSync(filePath, Buffer.alloc(STATE_FILE_MAX_BYTES + 1, 0x20));
    expect(refusalCode(() => readBoundedStateFile(filePath, { trustedRoot: root }))).toBe("oversize");
  });

  it("refuses a FIFO with no writer without blocking", () => {
    const fifoPath = path.join(makeRoot(), "seed-manifest.json");
    expect(spawnSync("mkfifo", [fifoPath]).status).toBe(0);

    const { stdout, elapsedMs } = readInChild(`
try {
  m.readBoundedStateFile(${JSON.stringify(fifoPath)}, { trustedRoot: ${JSON.stringify(path.dirname(fifoPath))} });
  console.log("read");
} catch (error) {
  console.log(error.code ?? "unexpected");
}`);
    expect(stdout).toBe("not_regular");
    expect(elapsedMs).toBeLessThan(STARTUP_BUDGET_MS);
  });

  it("refuses a directory, a symlink, a dangling symlink, a socket and a device", async () => {
    const root = makeRoot();
    const target = path.join(root, "target.json");
    fs.writeFileSync(target, "{}");

    const directory = path.join(root, "directory.json");
    fs.mkdirSync(directory);
    const symlink = path.join(root, "symlink.json");
    fs.symlinkSync(target, symlink);
    const dangling = path.join(root, "dangling.json");
    fs.symlinkSync(path.join(root, "nowhere.json"), dangling);

    const socketPath = path.join(root, "socket.json");
    const server = net.createServer().listen(socketPath);
    await once(server, "listening");
    try {
      for (const candidate of [symlink, dangling]) {
        expect(refusalCode(() => readBoundedStateFile(candidate, { trustedRoot: path.dirname(candidate) }))).toBe("symlink");
      }
      for (const candidate of [directory, socketPath, "/dev/null"]) {
        const started = performance.now();
        expect(refusalCode(() => readBoundedStateFile(candidate, { trustedRoot: path.dirname(candidate) }))).toBe("not_regular");
        expect(performance.now() - started).toBeLessThan(STARTUP_BUDGET_MS);
      }
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("refuses a hard-linked alias and a relative path", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    fs.writeFileSync(filePath, "{}");
    fs.linkSync(filePath, path.join(root, "alias.json"));
    expect(refusalCode(() => readBoundedStateFile(filePath, { trustedRoot: root }))).toBe("hard_linked");
    expect(refusalCode(() => readBoundedStateFile("seed-manifest.json", { trustedRoot: root }))).toBe("not_absolute");
  });

  it("does not block when the file is swapped for a FIFO between the checks and the open", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    const fifoPath = path.join(root, "staged-fifo");
    fs.writeFileSync(filePath, "{}");
    expect(spawnSync("mkfifo", [fifoPath]).status).toBe(0);

    // The hook runs between the lstat checks and the open.
    const body = `
import fs from "node:fs";
try {
  m.readBoundedStateFile(${JSON.stringify(filePath)}, {
    trustedRoot: ${JSON.stringify(root)},
    hooks: { afterPathCheck: () => fs.renameSync(${JSON.stringify(fifoPath)}, ${JSON.stringify(filePath)}) },
  });
  console.log("read");
} catch (error) {
  console.log(error.code ?? "unexpected");
}`;
    const { stdout, elapsedMs } = readInChild(body);
    expect(stdout).toBe("changed");
    expect(elapsedMs).toBeLessThan(STARTUP_BUDGET_MS);
    expect(fs.lstatSync(filePath).isFIFO()).toBe(true);
  });

  it("refuses a file swapped for a symlink, a directory or another file before the open", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    const other = path.join(root, "other.json");

    const swapThenRead = (swap: () => void) => {
      fs.rmSync(filePath, { recursive: true, force: true });
      fs.writeFileSync(filePath, "{}");
      return refusalCode(() => readBoundedStateFile(filePath, { trustedRoot: root, hooks: { afterPathCheck: swap } }));
    };

    expect(swapThenRead(() => {
      fs.writeFileSync(other, "{}");
      fs.rmSync(filePath);
      fs.symlinkSync(other, filePath);
    })).toBe("symlink");
    expect(swapThenRead(() => {
      fs.rmSync(filePath);
      fs.mkdirSync(filePath);
    })).toBe("changed");
    expect(swapThenRead(() => {
      fs.writeFileSync(other, "{}");
      fs.renameSync(other, filePath);
    })).toBe("changed");
  });

  it("refuses growth, oversize growth and truncation while reading", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    const readWith = (afterDescriptorCheck: () => void) => {
      fs.writeFileSync(filePath, "{\"version\":2}");
      return refusalCode(() => readBoundedStateFile(filePath, { trustedRoot: root, hooks: { afterDescriptorCheck } }));
    };

    expect(readWith(() => fs.appendFileSync(filePath, " "))).toBe("grown");
    expect(readWith(() => fs.appendFileSync(filePath, Buffer.alloc(STATE_FILE_MAX_BYTES, 0x20)))).toBe("oversize");
    expect(readWith(() => fs.truncateSync(filePath, 3))).toBe("truncated");
  });

  it("names the path and reason but never the contents", () => {
    const filePath = path.join(makeRoot(), "seed-manifest.json");
    const canary = randomBytes(24).toString("hex");
    fs.writeFileSync(filePath, `${canary}${" ".repeat(STATE_FILE_MAX_BYTES)}`);
    try {
      readBoundedStateFile(filePath, { trustedRoot: path.dirname(filePath) });
      throw new Error("expected an oversize refusal");
    } catch (error) {
      expect((error as Error).message).toContain(filePath);
      expect((error as Error).message).not.toContain(canary);
    }
  });

  it("refuses a state directory below the trusted root that is a symbolic link", () => {
    const { root, worktree, otherState } = worktreeBesideOtherInstance();
    fs.symlinkSync(otherState, path.join(worktree, ".paperclip"));
    const manifestPath = path.join(worktree, ".paperclip", "seed-manifest.json");
    expect(refusalCode(() => readBoundedStateFile(manifestPath, { trustedRoot: worktree }))).toBe("parent_symlink");
    // The link is refused before the entry is looked up, so a file missing in
    // the link target never reads as absent either.
    expect(refusalCode(() => readBoundedStateFile(path.join(worktree, ".paperclip", "missing.json"), {
      trustedRoot: worktree,
    }))).toBe("parent_symlink");

    // SUP-14087 uid-scoped state: the canonical directory is real, the scoped one a link.
    const scopedWorktree = path.join(root, "scoped-worktree");
    fs.mkdirSync(path.join(scopedWorktree, ".paperclip"), { recursive: true });
    fs.symlinkSync(otherState, path.join(scopedWorktree, ".paperclip", "uid-1000"));
    const scopedPath = path.join(scopedWorktree, ".paperclip", "uid-1000", "seed-manifest.json");
    expect(refusalCode(() => readBoundedStateFile(scopedPath, {
      trustedRoot: resolveWorktreeStateRoot(scopedPath),
    }))).toBe("parent_symlink");
  });

  it("follows links in the trusted root itself but refuses paths outside it", () => {
    const root = makeRoot();
    const realWorktree = path.join(root, "real-worktree");
    fs.mkdirSync(path.join(realWorktree, ".paperclip"), { recursive: true });
    const contents = randomBytes(16).toString("hex");
    fs.writeFileSync(path.join(realWorktree, ".paperclip", "seed-manifest.json"), contents);
    const linkedWorktree = path.join(root, "linked-worktree");
    fs.symlinkSync(realWorktree, linkedWorktree);

    const linkedPath = path.join(linkedWorktree, ".paperclip", "seed-manifest.json");
    expect(readBoundedStateFile(linkedPath, { trustedRoot: linkedWorktree })?.toString("utf8")).toBe(contents);
    expect(refusalCode(() => readBoundedStateFile(linkedPath, {
      trustedRoot: path.join(root, "other-worktree"),
    }))).toBe("parent_invalid");
    expect(refusalCode(() => readBoundedStateFile(linkedPath, { trustedRoot: "linked-worktree" }))).toBe("not_absolute");

    fs.writeFileSync(path.join(root, "file-worktree"), "");
    expect(refusalCode(() => readBoundedStateFile(path.join(root, "file-worktree", ".paperclip", "seed-manifest.json"), {
      trustedRoot: root,
    }))).toBe("parent_invalid");
  });

  // Descriptor paths (/proc/self/fd) keep the walk inside the checked
  // directory; other platforms only get the check before the open. The swap
  // runs after the entry checks, a window the pre-walk reader also had: it
  // reopened the state directory by path there and followed the swapped link.
  it.runIf(process.platform === "linux")("does not follow a state directory swapped for a link after its check", () => {
    const { worktree, otherState, otherContents } = worktreeBesideOtherInstance();
    const stateDirectory = path.join(worktree, ".paperclip");
    fs.mkdirSync(stateDirectory);
    const ownContents = randomBytes(16).toString("hex");
    const manifestPath = path.join(stateDirectory, "seed-manifest.json");
    fs.writeFileSync(manifestPath, ownContents);

    const bytes = readBoundedStateFile(manifestPath, {
      trustedRoot: worktree,
      hooks: {
        afterPathCheck: () => {
          fs.renameSync(stateDirectory, `${stateDirectory}-moved`);
          fs.symlinkSync(otherState, stateDirectory);
        },
      },
    });
    expect(bytes?.toString("utf8")).not.toBe(otherContents);
    expect(bytes?.toString("utf8")).toBe(ownContents);
  });

  it("refuses a state directory swapped for a link to itself between its check and its open", () => {
    const { worktree } = worktreeBesideOtherInstance();
    const stateDirectory = path.join(worktree, ".paperclip");
    fs.mkdirSync(stateDirectory);
    const manifestPath = path.join(stateDirectory, "seed-manifest.json");
    fs.writeFileSync(manifestPath, "{}");

    // The link names the same directory, so only the no-follow open refuses it.
    expect(refusalCode(() => readBoundedStateFile(manifestPath, {
      trustedRoot: worktree,
      hooks: {
        beforeDirectoryOpen: () => {
          fs.renameSync(stateDirectory, `${stateDirectory}-moved`);
          fs.symlinkSync(`${stateDirectory}-moved`, stateDirectory);
        },
      },
    }))).toBe("parent_symlink");
  });

  it("refuses a state directory swapped for another real directory between its check and its open", () => {
    const { worktree, otherState } = worktreeBesideOtherInstance();
    const stateDirectory = path.join(worktree, ".paperclip");
    fs.mkdirSync(stateDirectory);
    const manifestPath = path.join(stateDirectory, "seed-manifest.json");
    fs.writeFileSync(manifestPath, "{}");

    // No link is involved, so only the identity check refuses it.
    expect(refusalCode(() => readBoundedStateFile(manifestPath, {
      trustedRoot: worktree,
      hooks: {
        beforeDirectoryOpen: () => {
          fs.renameSync(stateDirectory, `${stateDirectory}-moved`);
          fs.renameSync(otherState, stateDirectory);
        },
      },
    }))).toBe("changed");
  });

  it.skipIf(runsAsRoot)("refuses a search-only state directory with a permission error that names the recovery", () => {
    const root = makeRoot();
    const stateDirectory = path.join(root, ".paperclip");
    fs.mkdirSync(stateDirectory);
    const manifestPath = path.join(stateDirectory, "seed-manifest.json");
    fs.writeFileSync(manifestPath, "{}");
    fs.chmodSync(stateDirectory, 0o100);

    try {
      readBoundedStateFile(manifestPath, { trustedRoot: root });
      throw new Error("expected a permission refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(BoundedStateFileError);
      expect((error as BoundedStateFileError).code).toBe("permission_denied");
      expect((error as Error).message).toContain(manifestPath);
      expect((error as Error).message).toContain("chmod u+rx");
      expect((error as Error).message).not.toContain("/proc/self/fd");
    } finally {
      fs.chmodSync(stateDirectory, 0o700);
    }
  });

  it("compares file identities exactly beyond 2^53", () => {
    const base = 2n ** 53n;
    // As Numbers these two inodes are the same value, which would accept a
    // swapped file; as bigints they differ.
    expect(Number(base)).toBe(Number(base + 1n));
    expect(isSameFileIdentity({ dev: 1n, ino: base }, { dev: 1n, ino: base + 1n })).toBe(false);
    expect(isSameFileIdentity({ dev: base, ino: 7n }, { dev: base + 1n, ino: 7n })).toBe(false);
    expect(isSameFileIdentity({ dev: 1n, ino: base }, { dev: 1n, ino: base })).toBe(true);
  });
});

describe("writeStateFileAtomic", () => {
  it("replaces the file with owner-only permissions and leaves no temporary file", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    const previousUmask = process.umask(0o000);
    try {
      fs.writeFileSync(filePath, "old", { mode: 0o644 });
      const previousInode = fs.statSync(filePath, { bigint: true }).ino;
      const contents = randomBytes(16).toString("hex");
      writeStateFileAtomic(filePath, contents, { trustedRoot: root });

      const stat = fs.statSync(filePath, { bigint: true });
      expect(stat.mode & 0o777n).toBe(0o600n);
      expect(stat.ino).not.toBe(previousInode);
      expect(readBoundedStateFile(filePath, { trustedRoot: root })?.toString("utf8")).toBe(contents);
      expect(fs.readdirSync(root)).toEqual(["seed-manifest.json"]);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("removes its temporary file and keeps the target when the rename fails", () => {
    const root = makeRoot();
    const directoryTarget = path.join(root, "seed-manifest.json");
    fs.mkdirSync(directoryTarget);
    fs.writeFileSync(path.join(directoryTarget, "keep"), "");

    expect(refusalCode(() => writeStateFileAtomic(directoryTarget, "{}", { trustedRoot: root }))).toBe("io_error");
    expect(fs.readdirSync(root)).toEqual(["seed-manifest.json"]);
    expect(fs.readdirSync(directoryTarget)).toEqual(["keep"]);
  });

  it("refuses a target that is a symlink, a dangling symlink or a hard link and leaves the outside file intact", () => {
    const root = makeRoot();
    const state = path.join(root, "state");
    fs.mkdirSync(state);
    const victim = path.join(root, "victim");
    const victimContents = randomBytes(16).toString("hex");
    fs.writeFileSync(victim, victimContents);
    const target = path.join(state, "seed-skip-no-source");

    fs.symlinkSync(victim, target);
    expect(refusalCode(() => writeStateFileAtomic(target, "{}", { trustedRoot: state }))).toBe("symlink");
    expect(fs.readlinkSync(target)).toBe(victim);
    fs.unlinkSync(target);

    const dangling = path.join(root, "dangling");
    fs.symlinkSync(dangling, target);
    expect(refusalCode(() => writeStateFileAtomic(target, "{}", { trustedRoot: state }))).toBe("symlink");
    expect(fs.existsSync(dangling)).toBe(false);
    fs.unlinkSync(target);

    fs.linkSync(victim, target);
    expect(refusalCode(() => writeStateFileAtomic(target, "{}", { trustedRoot: state }))).toBe("hard_linked");
    expect(fs.statSync(target).ino).toBe(fs.statSync(victim).ino);

    expect(fs.readFileSync(victim, "utf8")).toBe(victimContents);
    expect(fs.readdirSync(state)).toEqual(["seed-skip-no-source"]);
  });

  it("reports a directory at its temporary name, keeps it, and releases every descriptor", () => {
    const root = makeRoot();
    const filePath = path.join(root, "seed-manifest.json");
    vi.spyOn(Date, "now").mockReturnValue(36 ** 3);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const temporaryName = `.seed-manifest.json.${process.pid}.${(36 ** 3).toString(36)}.${(0.5).toString(36).slice(2)}.tmp`;
    fs.mkdirSync(path.join(root, temporaryName));

    const openDescriptors = () => (process.platform === "linux" ? fs.readdirSync("/proc/self/fd").length : 0);
    const descriptorsBefore = openDescriptors();
    try {
      writeStateFileAtomic(filePath, "{}", { trustedRoot: root });
      throw new Error("expected the write to be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(BoundedStateFileError);
      expect((error as BoundedStateFileError).code).toBe("io_error");
      expect((error as Error).message).toContain(filePath);
      expect((error as Error).message).toContain("EEXIST");
      expect((error as Error).message).not.toContain("/proc/self/fd");
    }
    expect(openDescriptors()).toBe(descriptorsBefore);
    expect(fs.lstatSync(path.join(root, temporaryName)).isDirectory()).toBe(true);
    expect(fs.readdirSync(root)).toEqual([temporaryName]);
  });

  it.skipIf(runsAsRoot)("reports a write failure with the state file path and a permission recovery, never a descriptor path", () => {
    const root = makeRoot();
    const stateDirectory = path.join(root, ".paperclip");
    fs.mkdirSync(stateDirectory);
    fs.chmodSync(stateDirectory, 0o500);
    const filePath = path.join(stateDirectory, "seed-manifest.json");

    try {
      writeStateFileAtomic(filePath, "{}", { trustedRoot: root });
      throw new Error("expected the write to be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(BoundedStateFileError);
      expect((error as BoundedStateFileError).code).toBe("permission_denied");
      expect((error as Error).message).toContain(filePath);
      expect((error as Error).message).toContain("write and search permission");
      expect((error as Error).message).toContain("chmod u+rwx");
      expect((error as Error).message).not.toContain("/proc/self/fd");
    }

    // The advised permission lets the same write through.
    fs.chmodSync(stateDirectory, fs.statSync(stateDirectory).mode | 0o700);
    writeStateFileAtomic(filePath, "{}", { trustedRoot: root });
    expect(readBoundedStateFile(filePath, { trustedRoot: root })?.toString("utf8")).toBe("{}");
  });

  // The rename names both entries through the walked directory descriptor, so
  // a state directory swapped for a link after the walk does not redirect the
  // temporary file or the target into another instance.
  it.runIf(process.platform === "linux")("renames inside the walked directory when it is swapped for a link before the rename", () => {
    const { worktree, otherState, otherContents } = worktreeBesideOtherInstance();
    const stateDirectory = path.join(worktree, ".paperclip");
    fs.mkdirSync(stateDirectory);
    const filePath = path.join(stateDirectory, "seed-manifest.json");
    const ownContents = randomBytes(16).toString("hex");
    const plantedContents = randomBytes(16).toString("hex");
    let temporaryName = "";

    writeStateFileAtomic(filePath, ownContents, {
      trustedRoot: worktree,
      hooks: {
        beforeRename: () => {
          [temporaryName] = fs.readdirSync(stateDirectory).filter((name) => name.endsWith(".tmp"));
          fs.renameSync(stateDirectory, `${stateDirectory}-moved`);
          fs.symlinkSync(otherState, stateDirectory);
          // A same-named temporary file in the other instance, which a rename
          // by path would move into this worktree or over the other manifest.
          fs.writeFileSync(path.join(otherState, temporaryName), plantedContents);
        },
      },
    });

    expect(temporaryName).not.toBe("");
    expect(fs.readdirSync(`${stateDirectory}-moved`)).toEqual(["seed-manifest.json"]);
    expect(fs.readFileSync(path.join(`${stateDirectory}-moved`, "seed-manifest.json"), "utf8")).toBe(ownContents);
    expect(fs.readFileSync(path.join(otherState, "seed-manifest.json"), "utf8")).toBe(otherContents);
    expect(fs.readFileSync(path.join(otherState, temporaryName), "utf8")).toBe(plantedContents);
  });

  it("refuses relative paths and a missing private directory", () => {
    const root = makeRoot();
    expect(() => writeStateFileAtomic("seed-manifest.json", "{}", { trustedRoot: root })).toThrow(BoundedStateFileError);
    expect(refusalCode(() => writeStateFileAtomic(path.join(root, "missing", "seed-manifest.json"), "{}", {
      trustedRoot: root,
    }))).toBe("parent_invalid");
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("refuses to write through a state directory below the trusted root that is a symbolic link", () => {
    const { root, worktree, otherState, otherContents } = worktreeBesideOtherInstance();
    fs.symlinkSync(otherState, path.join(worktree, ".paperclip"));
    const manifestPath = path.join(worktree, ".paperclip", "seed-manifest.json");
    expect(refusalCode(() => writeStateFileAtomic(manifestPath, "{}", { trustedRoot: worktree }))).toBe("parent_symlink");

    const scopedWorktree = path.join(root, "scoped-worktree");
    fs.mkdirSync(path.join(scopedWorktree, ".paperclip"), { recursive: true });
    fs.symlinkSync(otherState, path.join(scopedWorktree, ".paperclip", "uid-1000"));
    const scopedPath = path.join(scopedWorktree, ".paperclip", "uid-1000", "seed-manifest.json");
    expect(refusalCode(() => writeStateFileAtomic(scopedPath, "{}", {
      trustedRoot: resolveWorktreeStateRoot(scopedPath),
    }))).toBe("parent_symlink");

    // Nothing reached the other instance: no replacement and no temporary file.
    expect(fs.readdirSync(otherState)).toEqual(["seed-manifest.json"]);
    expect(fs.readFileSync(path.join(otherState, "seed-manifest.json"), "utf8")).toBe(otherContents);
  });

  it("refuses to write outside its trusted root", () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, "worktree"));
    expect(refusalCode(() => writeStateFileAtomic(path.join(root, "seed-manifest.json"), "{}", {
      trustedRoot: path.join(root, "worktree"),
    }))).toBe("parent_invalid");
    expect(fs.readdirSync(root)).toEqual(["worktree"]);
  });
});

describe("resolveWorktreeStateRoot", () => {
  it("trusts the directory that holds .paperclip for canonical and uid-scoped state only", () => {
    expect(resolveWorktreeStateRoot("/pool/tree/.paperclip/seed-manifest.json")).toBe("/pool/tree");
    expect(resolveWorktreeStateRoot("/pool/tree/.paperclip/uid-1001/seed-manifest.json")).toBe("/pool/tree");
    expect(resolveWorktreeStateRoot("/home/user/.paperclip/instances/default/seed-manifest.json"))
      .toBe("/home/user/.paperclip/instances/default");
  });

  it("refuses a root behind a link inside an enclosing .paperclip directory", () => {
    const { root, worktree } = worktreeBesideOtherInstance();
    const worktrees = path.join(root, "repo", ".paperclip", "worktrees");
    fs.mkdirSync(path.join(worktrees, "real", ".paperclip"), { recursive: true });
    // The default nested layout with real directories keeps its own root.
    expect(resolveWorktreeStateRoot(path.join(worktrees, "real", ".paperclip", "seed-manifest.json")))
      .toBe(path.join(worktrees, "real"));
    expect(resolveWorktreeStateRoot(path.join(worktrees, "real", ".paperclip", "uid-1001", "seed-manifest.json")))
      .toBe(path.join(worktrees, "real"));

    fs.mkdirSync(path.join(worktree, ".paperclip"));
    fs.symlinkSync(worktree, path.join(worktrees, "linked"));
    expect(refusalCode(() => resolveWorktreeStateRoot(path.join(worktrees, "linked", ".paperclip", "seed-manifest.json"))))
      .toBe("parent_symlink");
    expect(refusalCode(() => resolveWorktreeStateRoot(path.join(worktrees, "linked", ".paperclip", "uid-1001", "seed-manifest.json"))))
      .toBe("parent_symlink");
    expect(() => resolveWorktreeStateRoot(path.join(worktrees, "linked", ".paperclip", "seed-manifest.json")))
      .toThrow(`${path.join(worktrees, "linked")} is a symbolic link`);
  });
});
