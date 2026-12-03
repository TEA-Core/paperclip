/**
 * Bounded, regular-file-only, no-follow access to small worktree state files
 * (manifests and similar records under a private `.paperclip` directory).
 *
 * `existsSync` followed by `readFileSync` blocks forever on a FIFO with no
 * writer and follows symlinks and hard-link aliases. This reader instead:
 *
 * 1. takes a trusted state root (normally the directory that holds
 *    `.paperclip`, see {@link resolveWorktreeStateRoot}). Only the root may be
 *    reached through links. Every directory between the root and the file is
 *    opened one component at a time and must be a real directory, never a
 *    symbolic link, so a `.paperclip` or `uid-<uid>` link cannot redirect the
 *    read or the write to the state of another instance. Where the platform
 *    exposes descriptor paths (`/proc/self/fd` on Linux), the walk and every
 *    later step resolve through the opened directory descriptors, so a
 *    directory swapped for a link after its check is not followed either;
 * 2. `lstat`s the entry and rejects anything that is not a regular file
 *    (symlinks, directories, sockets, devices, FIFOs) without opening it;
 * 3. opens with `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`, so a path swapped to a
 *    symlink fails and a path swapped to a FIFO opens without waiting;
 * 4. `fstat`s the opened descriptor (regular file, same inode as the `lstat`,
 *    trusted owner, exactly one link, size within the limit) before reading;
 * 5. reads at most `maxBytes + 1` bytes and rejects growth, oversize and
 *    truncation; every descriptor is closed on every path.
 *
 * This module is self-contained (no relative imports) so the runtime
 * provisioner can load it through Node's type stripping without a build step.
 */
import fs from "node:fs";
import path from "node:path";

export const STATE_FILE_MAX_BYTES = 64 * 1024;

export type BoundedStateFileErrorCode =
  | "not_absolute"
  | "unsupported_platform"
  | "parent_invalid"
  | "parent_symlink"
  | "symlink"
  | "not_regular"
  | "changed"
  | "owner_mismatch"
  | "hard_linked"
  | "oversize"
  | "grown"
  | "truncated"
  | "permission_denied"
  | "io_error";

export class BoundedStateFileError extends Error {
  code: BoundedStateFileErrorCode;

  constructor(code: BoundedStateFileErrorCode, filePath: string, detail: string) {
    super(`Refusing worktree state file ${filePath}: ${detail}`);
    this.name = "BoundedStateFileError";
    this.code = code;
  }
}

/**
 * Test seams for check/use races. `beforeDirectoryOpen` runs for each
 * directory below the trusted root after its `lstat` checks and before its
 * open.
 */
type DirectoryWalkHooks = {
  beforeDirectoryOpen?: (component: string) => void;
};

export type BoundedStateFileReadOptions = {
  /**
   * Absolute directory the caller trusts. It may be reached through links;
   * every directory between it and the file must be a real directory.
   */
  trustedRoot: string;
  maxBytes?: number;
  /**
   * Test seams for check/use races. `afterDirectoryCheck` runs after the
   * directory walk and before the entry `lstat`; `afterPathCheck` runs after
   * the `lstat` checks and before the open; `afterDescriptorCheck` runs after
   * the `fstat` checks and before the read.
   */
  hooks?: DirectoryWalkHooks & {
    afterDirectoryCheck?: () => void;
    afterPathCheck?: () => void;
    afterDescriptorCheck?: () => void;
  };
};

export type StateFileWriteOptions = {
  /** Absolute directory the caller trusts; see {@link BoundedStateFileReadOptions.trustedRoot}. */
  trustedRoot: string;
  /**
   * Test seams for check/use races. `beforeRename` runs after the temporary
   * file is written and closed and before it is renamed over the target.
   */
  hooks?: DirectoryWalkHooks & {
    beforeRename?: () => void;
  };
};

export type StateFileRetireOptions = {
  /** Absolute directory the caller trusts; see {@link BoundedStateFileReadOptions.trustedRoot}. */
  trustedRoot: string;
  hooks?: DirectoryWalkHooks;
};

/**
 * Whether `error` refuses a state file because the file or a directory below
 * its trusted root is, or was swapped for, a symbolic link.
 */
export function isLinkRefusal(error: unknown): boolean {
  return error instanceof BoundedStateFileError && (error.code === "parent_symlink" || error.code === "symlink");
}

const RUN_AS_OWNER = " or run Paperclip as the owner of the state directory.";

const READ_PERMISSION_RECOVERY =
  "This user needs read and search permission on the state file and on every directory below its trusted state root;"
  + " search-only directories are refused. Grant that permission (for example `chmod u+rx` on the directory)"
  + RUN_AS_OWNER;

const WRITE_PERMISSION_RECOVERY =
  "This user needs write and search permission on the state directory. Grant that permission (for example"
  + " `chmod u+rwx` on the directory)"
  + RUN_AS_OWNER;

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

/**
 * The refusal for an unexpected fs error. Only the error code is kept: a raw fs
 * message names the descriptor path (`/proc/self/fd/<n>/...`) that the walk
 * used, not the state file the caller asked for.
 */
function fsFailure(
  filePath: string,
  detail: string,
  error: unknown,
  recovery: string = READ_PERMISSION_RECOVERY,
): BoundedStateFileError {
  const code = errorCode(error);
  if (code === "EACCES" || code === "EPERM") {
    return new BoundedStateFileError("permission_denied", filePath, `${detail}: permission denied. ${recovery}`);
  }
  return new BoundedStateFileError("io_error", filePath, `${detail}${code ? ` (${code})` : ""}.`);
}

const UID_SCOPED_STATE_DIRECTORY = /^uid-\d+$/;
const STATE_DIRECTORY_NAME = ".paperclip";

/**
 * The trusted root for a worktree state file: the directory that holds
 * `.paperclip`, for `<root>/.paperclip/<file>` and for the uid-scoped
 * `<root>/.paperclip/uid-<uid>/<file>` (SUP-14087). The state directories
 * below the root are then checked, so a `.paperclip` or `uid-<uid>` link to
 * another instance is refused. Any other layout trusts only the file's own
 * directory.
 *
 * A root inside an enclosing `.paperclip` (the default
 * `<repo>/.paperclip/worktrees/<branch>` layout) is accepted only when every
 * directory between that enclosing `.paperclip` and the root is a real
 * directory. Otherwise `<repo>/.paperclip/<link>/.paperclip/<file>` would make
 * a root behind `<link>` trusted, and the reader follows a trusted root.
 */
export function resolveWorktreeStateRoot(filePath: string): string {
  const stateDirectory = path.dirname(path.resolve(filePath));
  const parent = path.dirname(stateDirectory);
  let root: string;
  if (path.basename(stateDirectory) === STATE_DIRECTORY_NAME) {
    root = parent;
  } else if (UID_SCOPED_STATE_DIRECTORY.test(path.basename(stateDirectory)) && path.basename(parent) === STATE_DIRECTORY_NAME) {
    root = path.dirname(parent);
  } else {
    return stateDirectory;
  }
  refuseLinkBelowEnclosingStateDirectory(filePath, root);
  return root;
}

function refuseLinkBelowEnclosingStateDirectory(filePath: string, root: string): void {
  const components = root.split(path.sep);
  const enclosing = components.lastIndexOf(STATE_DIRECTORY_NAME);
  if (enclosing === -1) return;
  let current = components.slice(0, enclosing + 1).join(path.sep);
  for (const component of components.slice(enclosing + 1)) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      // A missing directory reads as absent; the walk reports anything else.
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
      throw fsFailure(filePath, "a directory above its trusted state root could not be inspected", error);
    }
    if (stat.isSymbolicLink()) {
      throw new BoundedStateFileError(
        "parent_symlink",
        filePath,
        `${current} is a symbolic link below the enclosing .paperclip directory of its trusted state root.`
          + " Place the link above that innermost .paperclip directory, or relocate the state root.",
      );
    }
  }
}

function describeNonRegular(stat: fs.Stats | fs.BigIntStats): string {
  if (stat.isSymbolicLink()) return "it is a symbolic link";
  if (stat.isDirectory()) return "it is a directory";
  if (stat.isFIFO()) return "it is a FIFO";
  if (stat.isSocket()) return "it is a socket";
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return "it is a device";
  return "it is not a regular file";
}

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is released either way; the caller reports its own error.
  }
}

/**
 * Whether two BigInt stats name the same file. Device and inode numbers are
 * compared as exact bigints; converting them to Number could make distinct
 * files above 2^53 compare equal and accept a swapped file.
 */
export function isSameFileIdentity(
  a: Pick<fs.BigIntStats, "dev" | "ino">,
  b: Pick<fs.BigIntStats, "dev" | "ino">,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

type OpenFlags = { noFollow: number; nonBlock: number; noCtty: number; directory: number };

function requireNoFollowFlags(filePath: string): OpenFlags {
  const { O_NOFOLLOW, O_NONBLOCK, O_NOCTTY, O_DIRECTORY } = fs.constants;
  // Without O_NOFOLLOW/O_NONBLOCK/O_DIRECTORY an open could follow a swapped
  // symlink, block on a FIFO, or accept a non-directory as a parent, so fail
  // closed rather than degrade.
  if (typeof O_NOFOLLOW !== "number" || typeof O_NONBLOCK !== "number" || typeof O_DIRECTORY !== "number") {
    throw new BoundedStateFileError(
      "unsupported_platform",
      filePath,
      "this platform cannot open files without following links and without blocking.",
    );
  }
  return {
    noFollow: O_NOFOLLOW,
    nonBlock: O_NONBLOCK,
    noCtty: typeof O_NOCTTY === "number" ? O_NOCTTY : 0,
    directory: O_DIRECTORY,
  };
}

function trustedOwners(directoryStat: fs.BigIntStats): Set<number> | null {
  const euid = typeof process.geteuid === "function" ? process.geteuid() : null;
  if (euid === null) return null;
  // The directory owner controls the directory's entries, so a file it owns is
  // as trustworthy as the directory itself; anyone else's file is refused.
  return new Set([euid, Number(directoryStat.uid)]);
}

type TrustedDirectory = {
  fd: number;
  stat: fs.BigIntStats;
  /** A path that names `name` inside this directory. */
  entry: (name: string) => string;
};

/**
 * The Linux descriptor path of an open directory, when it resolves to that same
 * directory. A path through it stays inside the directory the descriptor holds
 * even after the directory is renamed or replaced by a link, which gives
 * `openat`-style traversal without native bindings.
 */
function descriptorDirectoryPath(fd: number, stat: fs.BigIntStats): string | null {
  if (process.platform !== "linux") return null;
  const candidate = `/proc/self/fd/${fd}`;
  try {
    return isSameFileIdentity(fs.statSync(candidate, { bigint: true }), stat) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Open the directory that holds `filePath`, walking down from `trustedRoot` one
 * component at a time. Returns `null` when the root or a directory below it
 * does not exist. The caller owns and must close the returned descriptor.
 */
function openTrustedDirectory(
  filePath: string,
  trustedRoot: string,
  flags: OpenFlags,
  hooks: DirectoryWalkHooks | undefined,
): TrustedDirectory | null {
  if (typeof trustedRoot !== "string" || !path.isAbsolute(trustedRoot)) {
    throw new BoundedStateFileError("not_absolute", filePath, "its trusted state root must be an absolute path.");
  }
  const root = path.resolve(trustedRoot);
  const relativeDirectory = path.relative(root, path.dirname(path.resolve(filePath)));
  if (
    relativeDirectory === ".."
    || relativeDirectory.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeDirectory)
  ) {
    throw new BoundedStateFileError("parent_invalid", filePath, "it is outside its trusted state root.");
  }
  const components = relativeDirectory === "" ? [] : relativeDirectory.split(path.sep);
  const directoryFlags = fs.constants.O_RDONLY | flags.directory | flags.nonBlock;

  let fd: number;
  let directoryPath: string;
  try {
    // The root is trusted, so links in it are followed; nothing below it is.
    directoryPath = fs.realpathSync(root);
    fd = fs.openSync(directoryPath, directoryFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ENOTDIR") {
      throw new BoundedStateFileError("parent_invalid", filePath, "its trusted state root is not a directory.");
    }
    throw fsFailure(filePath, "its trusted state root could not be opened", error);
  }

  let owned: number | null = fd;
  try {
    let stat = fs.fstatSync(fd, { bigint: true });
    const anchored = descriptorDirectoryPath(fd, stat) !== null;
    const entryPath = (directoryFd: number, directory: string, name: string) =>
      anchored ? `/proc/self/fd/${directoryFd}/${name}` : path.join(directory, name);

    for (const component of components) {
      const componentPath = entryPath(fd, directoryPath, component);
      let componentStat: fs.BigIntStats;
      try {
        componentStat = fs.lstatSync(componentPath, { bigint: true });
      } catch (error) {
        if (errorCode(error) === "ENOENT") return null;
        throw fsFailure(filePath, "a directory below its trusted state root could not be inspected", error);
      }
      if (componentStat.isSymbolicLink()) {
        throw new BoundedStateFileError("parent_symlink", filePath, "a directory below its trusted state root is a symbolic link.");
      }
      if (!componentStat.isDirectory()) {
        throw new BoundedStateFileError("parent_invalid", filePath, "a path below its trusted state root is not a directory.");
      }

      hooks?.beforeDirectoryOpen?.(component);
      let next: number;
      try {
        next = fs.openSync(componentPath, directoryFlags | flags.noFollow);
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") return null;
        if (code === "ELOOP" || code === "ENOTDIR") {
          // A no-follow directory open of a link fails with ELOOP or, on
          // Linux, ENOTDIR; the entry tells a swapped-in link from a file.
          let swappedForLink = code === "ELOOP";
          try {
            swappedForLink ||= fs.lstatSync(componentPath).isSymbolicLink();
          } catch {
            // Gone again; it was replaced either way.
          }
          throw new BoundedStateFileError(
            swappedForLink ? "parent_symlink" : "changed",
            filePath,
            swappedForLink
              ? "a directory below its trusted state root was replaced by a symbolic link while being opened."
              : "a directory below its trusted state root was replaced while being opened.",
          );
        }
        throw fsFailure(filePath, "a directory below its trusted state root could not be opened", error);
      }
      fs.closeSync(fd);
      fd = next;
      owned = next;
      stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isDirectory() || !isSameFileIdentity(stat, componentStat)) {
        throw new BoundedStateFileError(
          "changed",
          filePath,
          "a directory below its trusted state root was replaced while being opened.",
        );
      }
      directoryPath = path.join(directoryPath, component);
    }

    const directoryFd = fd;
    const directory = directoryPath;
    owned = null;
    return { fd: directoryFd, stat, entry: (name) => entryPath(directoryFd, directory, name) };
  } catch (error) {
    if (error instanceof BoundedStateFileError) throw error;
    throw new BoundedStateFileError("io_error", filePath, "its directory could not be inspected.");
  } finally {
    if (owned !== null) fs.closeSync(owned);
  }
}

/**
 * Read a small state file without following links or blocking.
 *
 * Returns `null` when the path does not exist. Throws
 * {@link BoundedStateFileError} for every other refusal; the message names the
 * path and the reason but never the file's contents.
 */
export function readBoundedStateFile(filePath: string, options: BoundedStateFileReadOptions): Buffer | null {
  const maxBytes = options.maxBytes ?? STATE_FILE_MAX_BYTES;
  if (!path.isAbsolute(filePath)) {
    throw new BoundedStateFileError("not_absolute", filePath, "state file paths must be absolute.");
  }
  const flags = requireNoFollowFlags(filePath);
  const directory = openTrustedDirectory(filePath, options.trustedRoot, flags, options.hooks);
  if (directory === null) return null;

  try {
    options.hooks?.afterDirectoryCheck?.();
    return readDirectoryEntry(directory, path.basename(filePath), filePath, flags, maxBytes, options.hooks);
  } finally {
    fs.closeSync(directory.fd);
  }
}

/**
 * Read the entry `name` of an opened trusted directory with the checks of
 * {@link readBoundedStateFile}. Refusals name `filePath`.
 */
function readDirectoryEntry(
  directory: TrustedDirectory,
  name: string,
  filePath: string,
  flags: OpenFlags,
  maxBytes: number,
  hooks: BoundedStateFileReadOptions["hooks"],
): Buffer | null {
  const entryPath = directory.entry(name);
  // BigInt stats keep `dev`/`ino` exact; Number stats lose precision above
  // 2^53, which could make two distinct files compare as the same inode.
  let pathStat: fs.BigIntStats;
  try {
    pathStat = fs.lstatSync(entryPath, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw fsFailure(filePath, "its metadata could not be read", error);
  }
  if (pathStat.isSymbolicLink()) {
    throw new BoundedStateFileError("symlink", filePath, "it is a symbolic link.");
  }
  if (!pathStat.isFile()) {
    throw new BoundedStateFileError("not_regular", filePath, `${describeNonRegular(pathStat)}.`);
  }

  hooks?.afterPathCheck?.();

  let fd: number;
  try {
    fd = fs.openSync(entryPath, fs.constants.O_RDONLY | flags.noFollow | flags.nonBlock | flags.noCtty);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new BoundedStateFileError("symlink", filePath, "it was replaced by a symbolic link while being opened.");
    }
    if (code === "ENXIO" || code === "EISDIR" || code === "EMLINK") {
      throw new BoundedStateFileError("changed", filePath, "it was replaced by a non-regular file while being opened.");
    }
    throw fsFailure(filePath, "it could not be opened", error);
  }

  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new BoundedStateFileError("changed", filePath, `the opened file is not regular (${describeNonRegular(fdStat)}).`);
    }
    if (!isSameFileIdentity(fdStat, pathStat)) {
      throw new BoundedStateFileError("changed", filePath, "it was replaced while being opened.");
    }
    const owners = trustedOwners(directory.stat);
    if (owners !== null && !owners.has(Number(fdStat.uid))) {
      throw new BoundedStateFileError("owner_mismatch", filePath, "it is owned by an untrusted user.");
    }
    if (fdStat.nlink !== 1n) {
      throw new BoundedStateFileError("hard_linked", filePath, "it has more than one hard link.");
    }
    if (fdStat.size > BigInt(maxBytes)) {
      throw new BoundedStateFileError("oversize", filePath, `it is larger than ${maxBytes} bytes.`);
    }
    // Bounded by maxBytes above, so the conversion is exact.
    const expectedSize = Number(fdStat.size);

    hooks?.afterDescriptorCheck?.();

    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > maxBytes) {
      throw new BoundedStateFileError("oversize", filePath, `it grew beyond ${maxBytes} bytes while being read.`);
    }
    if (total > expectedSize) {
      throw new BoundedStateFileError("grown", filePath, "it grew while being read.");
    }
    if (total < expectedSize) {
      throw new BoundedStateFileError("truncated", filePath, "it was truncated while being read.");
    }
    return buffer.subarray(0, total);
  } catch (error) {
    if (error instanceof BoundedStateFileError) throw error;
    throw new BoundedStateFileError("io_error", filePath, "it could not be read.");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically replace a state file inside an existing private directory:
 * exclusive temporary file (mode 0600), fsync, rename over the target, then
 * fsync the directory so the rename itself is durable. The directory is reached
 * through the same trusted-root walk as {@link readBoundedStateFile}, so a
 * linked state directory is refused before anything is written, and on Linux
 * the rename names both entries through the walked directory descriptor. The
 * temporary file this call created is removed on any failure, so a reader sees
 * either the old or the new contents. Every failure is a
 * {@link BoundedStateFileError} that names `filePath`, never a descriptor path.
 */
export function writeStateFileAtomic(
  filePath: string,
  contents: string | Uint8Array,
  options: StateFileWriteOptions,
): void {
  if (!path.isAbsolute(filePath)) {
    throw new BoundedStateFileError("not_absolute", filePath, "state file paths must be absolute.");
  }
  const flags = requireNoFollowFlags(filePath);
  const directory = openTrustedDirectory(filePath, options.trustedRoot, flags, options.hooks);
  if (directory === null) {
    throw new BoundedStateFileError("parent_invalid", filePath, "its directory does not exist.");
  }
  const name = path.basename(filePath);
  const temporaryPath = directory.entry(
    `.${name}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  const data = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;

  let fd: number | null = null;
  let created = false;
  let renamed = false;
  let step = "its temporary file could not be created";
  try {
    fd = fs.openSync(
      temporaryPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | flags.noFollow,
      0o600,
    );
    created = true;
    step = "its temporary file could not be written";
    fs.fchmodSync(fd, 0o600);
    let written = 0;
    while (written < data.length) {
      written += fs.writeSync(fd, data, written, data.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    options.hooks?.beforeRename?.();
    step = "it could not be replaced";
    fs.renameSync(temporaryPath, directory.entry(name));
    renamed = true;
    step = "its directory could not be synced";
    fs.fsyncSync(directory.fd);
  } catch (error) {
    if (error instanceof BoundedStateFileError) throw error;
    throw fsFailure(filePath, step, error, WRITE_PERMISSION_RECOVERY);
  } finally {
    if (fd !== null) closeQuietly(fd);
    // Only a temporary file this call created is removed. Whatever else sits at
    // that name (an entry planted there, a directory) is left alone.
    if (created && !renamed) {
      try {
        fs.unlinkSync(temporaryPath);
      } catch {
        // Already gone; the original failure is the one reported.
      }
    }
    closeQuietly(directory.fd);
  }
}

/**
 * Remove a state file only when its contents satisfy `shouldRetire`, with the
 * removal bound to that decision. The file is first read in place with the
 * checks of {@link readBoundedStateFile} and judged; one that does not qualify
 * or cannot be read is never moved. A qualifying file is renamed to a private
 * tombstone name inside the walked state directory, read and judged again, and
 * only that judged file is unlinked. If the moved file no longer qualifies or
 * cannot be read, it is put back under its name. A writer that lands at the name
 * while the moved file is judged is therefore never removed: its file stays, and
 * it supersedes the moved file, as its atomic rename would have. Concurrent
 * readers can find a qualifying file absent while it is judged again.
 *
 * Returns whether a file was retired; a missing or non-regular entry is left
 * alone and not retired. Every failure is a {@link BoundedStateFileError} that
 * names `filePath`.
 */
export function retireStateFileIf(
  filePath: string,
  shouldRetire: (contents: Buffer) => boolean,
  options: StateFileRetireOptions,
): boolean {
  if (!path.isAbsolute(filePath)) {
    throw new BoundedStateFileError("not_absolute", filePath, "state file paths must be absolute.");
  }
  const flags = requireNoFollowFlags(filePath);
  const directory = openTrustedDirectory(filePath, options.trustedRoot, flags, options.hooks);
  if (directory === null) return false;
  const name = path.basename(filePath);
  const entryPath = directory.entry(name);
  const tombstoneName = `.${name}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.retiring`;
  const tombstonePath = directory.entry(tombstoneName);

  try {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(entryPath, { bigint: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw fsFailure(filePath, "its metadata could not be read", error);
    }
    if (!stat.isFile()) return false;

    const qualifies = (entryName: string) => {
      const contents = readDirectoryEntry(directory, entryName, filePath, flags, STATE_FILE_MAX_BYTES, undefined);
      return contents !== null && shouldRetire(contents);
    };
    if (!qualifies(name)) return false;

    try {
      fs.renameSync(entryPath, tombstonePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw fsFailure(filePath, "it could not be moved aside to be judged", error, WRITE_PERMISSION_RECOVERY);
    }

    let retire = false;
    try {
      retire = qualifies(tombstoneName);
    } finally {
      if (!retire) restoreTombstone(entryPath, tombstonePath, filePath);
    }
    if (!retire) return false;

    try {
      fs.unlinkSync(tombstonePath);
      fs.fsyncSync(directory.fd);
    } catch (error) {
      throw fsFailure(filePath, "it could not be removed", error, WRITE_PERMISSION_RECOVERY);
    }
    return true;
  } finally {
    closeQuietly(directory.fd);
  }
}

/**
 * Put a judged file that is not retired back under its name. A file that took
 * the name meanwhile is newer and is kept.
 */
function restoreTombstone(entryPath: string, tombstonePath: string, filePath: string): void {
  const leftAt = path.join(path.dirname(filePath), path.basename(tombstonePath));
  try {
    fs.linkSync(tombstonePath, entryPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return;
    if (code !== "EEXIST") {
      // Not every filesystem or file owner allows a hard link, so a free name
      // takes the file back by rename.
      try {
        if (fs.lstatSync(entryPath, { throwIfNoEntry: false }) === undefined) {
          fs.renameSync(tombstonePath, entryPath);
          return;
        }
      } catch (renameError) {
        throw fsFailure(
          filePath,
          `it could not be restored after it was judged and was left at ${leftAt}`,
          renameError,
          WRITE_PERMISSION_RECOVERY,
        );
      }
    }
  }
  try {
    fs.unlinkSync(tombstonePath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw fsFailure(filePath, `its judged copy could not be removed from ${leftAt}`, error, WRITE_PERMISSION_RECOVERY);
    }
  }
}
