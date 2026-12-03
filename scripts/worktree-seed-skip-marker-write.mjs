#!/usr/bin/env node
// Records a no-source seed skip for shell provisioners
// (scripts/provision-worktree-runtime.sh).
//
// Usage: node scripts/worktree-seed-skip-marker-write.mjs <marker-path> <reason> [<source-config-path>]
//
// The marker is written through the shared atomic state-file writer: exclusive
// no-follow temporary file renamed into place inside the state directory that
// the trusted-root walk reached. A linked `.paperclip` or `uid-<uid>` state
// directory, and a marker that is a symbolic link (dangling or not) or a
// hard-linked file, are refused, so the write never reaches a file outside the
// worktree state. Exits 3 after printing the reason on stderr when the write is
// refused; other exits are usage or internal errors.
import path from "node:path";

const REFUSED_EXIT = 3;

const [markerArgument, reason, sourceConfigPath] = process.argv.slice(2);
if (!markerArgument || !reason || process.argv.length > 5) {
  process.stderr.write("usage: worktree-seed-skip-marker-write.mjs <marker-path> <reason> [<source-config-path>]\n");
  process.exit(2);
}

const { resolveWorktreeStateRoot, writeStateFileAtomic } = await import(
  new URL("../packages/shared/src/bounded-state-file.ts", import.meta.url).href
);

const markerPath = path.resolve(markerArgument);
const marker = { reason, sourceConfigPath: sourceConfigPath || null, at: new Date().toISOString() };
try {
  writeStateFileAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`, {
    trustedRoot: resolveWorktreeStateRoot(markerPath),
  });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Worktree seed skip marker could not be written."}\n`);
  process.exit(REFUSED_EXIT);
}
