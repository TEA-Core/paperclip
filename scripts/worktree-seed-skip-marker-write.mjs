#!/usr/bin/env node
// Records a no-source seed skip for shell provisioners
// (scripts/provision-worktree-runtime.sh).
//
// Usage: node scripts/worktree-seed-skip-marker-write.mjs <marker-path> <manifest-path> <reason> [<source-config-path>]
//
// The marker is written through the shared atomic state-file writer: exclusive
// no-follow temporary file renamed into place inside the state directory that
// the trusted-root walk reached. A linked `.paperclip` or `uid-<uid>` state
// directory is refused, and a linked marker is replaced, never written through.
// Then a seed manifest on which no seed attempt ever started is retired, so the
// marker becomes the state's evidence. The manifest is judged and removed as
// one step: a manifest written while it is judged is never removed.
// Exits 3 after printing the reason on stderr when the write or the retirement
// is refused; other exits are usage or internal errors.
import path from "node:path";

const REFUSED_EXIT = 3;

const [markerArgument, manifestArgument, reason, sourceConfigPath] = process.argv.slice(2);
if (!markerArgument || !manifestArgument || !reason || process.argv.length > 6) {
  process.stderr.write(
    "usage: worktree-seed-skip-marker-write.mjs <marker-path> <manifest-path> <reason> [<source-config-path>]\n",
  );
  process.exit(2);
}

const sharedSource = new URL("../packages/shared/src/", import.meta.url);
const { resolveWorktreeStateRoot, retireStateFileIf, writeStateFileAtomic } = await import(
  new URL("bounded-state-file.ts", sharedSource).href
);
const { isUnstartedWorktreeSeedManifestBytes } = await import(
  new URL("worktree-initialization-manifest.ts", sharedSource).href
);

const markerPath = path.resolve(markerArgument);
const manifestPath = path.resolve(manifestArgument);
const marker = { reason, sourceConfigPath: sourceConfigPath || null, at: new Date().toISOString() };
try {
  writeStateFileAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`, {
    trustedRoot: resolveWorktreeStateRoot(markerPath),
  });
  retireStateFileIf(manifestPath, isUnstartedWorktreeSeedManifestBytes, {
    trustedRoot: resolveWorktreeStateRoot(manifestPath),
  });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Worktree seed skip could not be recorded."}\n`);
  process.exit(REFUSED_EXIT);
}
