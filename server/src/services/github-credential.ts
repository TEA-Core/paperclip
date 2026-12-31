import { createSign } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { projectWorkspaces, projects } from "@paperclipai/db";
import type { SecretVersionSelector } from "@paperclipai/shared";
import { secretService } from "./secrets.js";
import { logger } from "../middleware/logger.js";

export const GITHUB_TOKEN_SECRET_NAMES = ["GITHUB_TOKEN", "GH_TOKEN", "PAPERCLIP_GITHUB_TOKEN"] as const;

export const GITHUB_APP_PRIVATE_KEY_SECRET_NAME = "GITHUB_APP_PRIVATE_KEY";

export const GITHUB_APP_ID = "4595159";

/**
 * The identity of a GitHub App for installation-token minting: its numeric App id (used as
 * the JWT `iss`) and the secret-store name holding its private key. `resolveAppInstallationToken`
 * accepts one so a company can mint tokens for more than one installed App; the token cache is
 * keyed by this identity so one App's token is never served to a caller asking for another.
 */
export interface GitHubAppDescriptor {
  appId: string;
  privateKeySecretName: string;
}

/** Default App identity: app 4595159, private key under GITHUB_APP_PRIVATE_KEY. */
export const DEFAULT_GITHUB_APP: GitHubAppDescriptor = {
  appId: GITHUB_APP_ID,
  privateKeySecretName: GITHUB_APP_PRIVATE_KEY_SECRET_NAME,
};

/**
 * The fleet App identity: app 4809618, private key under GITHUB_APP_PRIVATE_KEY_FLEET. It is
 * deliberately a separate, least-privilege identity from the CI App (4595159 / GITHUB_APP_PRIVATE_KEY)
 * so agent runs do not share the identity GitHub Actions uses to open PRs.
 */
export const FLEET_GITHUB_APP_ID = "4809618";
export const FLEET_GITHUB_APP_PRIVATE_KEY_SECRET_NAME = "GITHUB_APP_PRIVATE_KEY_FLEET";
export const FLEET_GITHUB_APP: GitHubAppDescriptor = {
  appId: FLEET_GITHUB_APP_ID,
  privateKeySecretName: FLEET_GITHUB_APP_PRIVATE_KEY_SECRET_NAME,
};

/**
 * The registry of Apps the installation-token broker may select. Each entry is a single,
 * pre-paired descriptor — `appId` and `privateKeySecretName` are authored together and selected
 * together by name, so one App's id can never be paired with another App's key (the 401 that
 * results from such a mix is impossible to express through this registry rather than merely
 * discouraged). Selection is by NAME; there is no surface that assembles a descriptor from an
 * independent appId and an independent secret name.
 */
export const GITHUB_APP_REGISTRY = {
  default: DEFAULT_GITHUB_APP,
  fleet: FLEET_GITHUB_APP,
} as const;

/** The name of a broker-selectable App, as stored in GITHUB_APP_REGISTRY. */
export type GitHubAppDescriptorName = keyof typeof GITHUB_APP_REGISTRY;

/** Env var naming which GITHUB_APP_REGISTRY entry the broker mints with (default "default"). */
export const BROKER_GITHUB_APP_ENV = "PAPERCLIP_GITHUB_BROKER_APP";

/**
 * Thrown at load when the broker is configured to select an App descriptor that is not in the
 * registry. Fail-fast is intentional: a silently-wrong App would mint a JWT under the wrong
 * issuer and surface as an opaque 401 at request time, so a bad name must break startup, not
 * the first mint.
 */
export class GitHubAppConfigurationError extends Error {
  readonly code = "github_app_misconfigured" as const;

  constructor(message: string) {
    super(message);
    this.name = "GitHubAppConfigurationError";
  }
}

/**
 * Resolve the installation-token broker's App descriptor from a registry name.
 *
 * An empty/absent name selects the default App so every existing caller keeps working untouched.
 * A known name returns its pre-paired descriptor; an unknown name throws
 * {@link GitHubAppConfigurationError} with the offending name and the valid set, rather than
 * falling back to the default App (a silent fallback would mint under the wrong issuer).
 */
export function resolveBrokerGitHubApp(
  name?: string,
): GitHubAppDescriptor {
  const trimmed = name?.trim();
  if (!trimmed) return GITHUB_APP_REGISTRY.default;
  if (!Object.hasOwn(GITHUB_APP_REGISTRY, trimmed)) {
    throw new GitHubAppConfigurationError(
      `Unknown GitHub App descriptor "${trimmed}"; valid names: ${Object.keys(GITHUB_APP_REGISTRY).join(", ")}`,
    );
  }
  return GITHUB_APP_REGISTRY[trimmed as GitHubAppDescriptorName];
}

export type GitHubTokenScope = "app_installation" | "project_env" | "company";

export interface GitHubTokenResolution {
  token: string;
  scope: GitHubTokenScope;
  secretName: string;
  installationId?: string;
  /** Epoch millis when the minted installation token expires (present for app_installation scope). */
  expiresAt?: number;
}

export interface GitHubTokenResolutionFailure {
  token: null;
  reason: string;
}

export type GitHubTokenResult = GitHubTokenResolution | GitHubTokenResolutionFailure;

export function isGitHubTokenResolution(r: GitHubTokenResult): r is GitHubTokenResolution {
  return r.token !== null;
}

interface CachedAppToken {
  token: string;
  installationId: string;
  expiresAt: number;
}

export const appTokenCache = new Map<string, CachedAppToken>();

/**
 * Cache key for one minted installation token. It is a JSON tuple, not a `:`-joined
 * string, so no company, App, owner, repo or permission value can bleed into a
 * neighbouring field and make two distinct requests share one key. The permission set is
 * canonicalised (sorted by name) so order never splits a key, while any difference in the
 * requested permissions always does: a read-only token is never served to a request for a
 * different permission set, nor the reverse. No permission set (the installation's full
 * grant) is its own key.
 */
export function appTokenCacheKey(
  companyId: string,
  appId: string,
  owner: string | undefined,
  repo: string | undefined,
  permissions?: Record<string, unknown>,
): string {
  const permissionsKey = permissions
    ? JSON.stringify(Object.entries(permissions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : "";
  return JSON.stringify([companyId, appId, owner ?? "", repo ?? "", permissionsKey]);
}

const CACHE_SAFETY_MARGIN_MS = 5 * 60 * 1000;

const GH_API_BASE = "https://api.github.com";

const GH_FETCH_TIMEOUT_MS = 15_000;

function generateAppJWT(privateKey: string, appId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iat: now - 10, exp: now + 60, iss: appId };
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const data = `${header}.${body}`;
  const sig = createSign("RSA-SHA256").update(data).sign(privateKey, "base64url");
  return `${data}.${sig}`;
}

async function ghAppFetch(
  path: string,
  jwt: string,
  method = "GET",
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<any> {
  const controller = new AbortController();
  // A caller's end-to-end deadline cancels this request too, not only its own wait for the answer.
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error(`GitHub App API timeout after ${GH_FETCH_TIMEOUT_MS}ms: ${path}`)),
    GH_FETCH_TIMEOUT_MS,
  );
  try {
    // `redirect: "error"`: a 3xx from the App API is never followed. Following one would
    // re-send the App JWT to wherever the Location points and turn a refused lookup into a
    // different request than the one the caller authorized; fail closed instead.
    const res = await fetch(`${GH_API_BASE}${path}`, {
      method,
      redirect: "error",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" && body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`GitHub App API ${method} ${path} → ${res.status}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Await `promise`, but reject with the signal's reason as soon as `signal`
 * aborts. Some secret providers honour the signal they are handed and some
 * do not; a slow lookup that ignores it must not outlive the caller's shared
 * deadline. The underlying work is abandoned, not cancelled, when it lost
 * the race — its handlers stay attached so a late rejection is never
 * unhandled.
 */
async function withAbort<T>(input: Promise<T>, signal?: AbortSignal): Promise<T> {
  const promise = Promise.resolve(input);
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    // Attach the input handlers first: a promise that was created before an
    // already-aborted signal must never lose its rejection handler to the
    // early exit below, or the provider rejection escapes unhandled.
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isExpired(cached: CachedAppToken, now: number): boolean {
  return now >= cached.expiresAt - CACHE_SAFETY_MARGIN_MS;
}

/**
 * The minimal secret-store surface App-token minting needs. Deliberately narrower than
 * `secretService(db)` so a credential provider (e.g. the git remote auth provider) can pass
 * its own secret deps without pulling the whole secret service along.
 */
export interface AppInstallationTokenSecrets {
  getByName: (companyId: string, name: string) => Promise<{ id: string } | null | undefined>;
  resolveSecretValue: (
    companyId: string,
    secretId: string,
    version: number | "latest",
    contextOrOptions?: any,
  ) => Promise<string>;
}

/**
 * Read-only peek at an already-cached default-App installation token for one repo.
 * It never reads a secret, never mints a token and never touches the database, so a
 * caller that must make zero external writes (release-assurance shadow mode) can use
 * a warm credential and otherwise refuse. Owner and repo match case-insensitively
 * because the cache key keeps whatever casing its minting caller used.
 */
export function peekWarmAppInstallationToken(
  companyId: string,
  owner: string,
  repo: string,
  app: GitHubAppDescriptor = DEFAULT_GITHUB_APP,
): GitHubTokenResolution | null {
  const wanted = appTokenCacheKey(companyId, app.appId, owner, repo).toLowerCase();
  const now = Date.now();
  for (const [key, cached] of appTokenCache) {
    if (key.toLowerCase() !== wanted || isExpired(cached, now)) continue;
    return {
      token: cached.token,
      scope: "app_installation",
      secretName: app.privateKeySecretName,
      installationId: cached.installationId,
      expiresAt: cached.expiresAt,
    };
  }
  return null;
}

export async function resolveAppInstallationToken(
  companyId: string,
  secrets: AppInstallationTokenSecrets,
  owner?: string,
  repo?: string,
  accessContext?: Record<string, unknown>,
  app: GitHubAppDescriptor = DEFAULT_GITHUB_APP,
  permissions?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<GitHubTokenResolution | null> {
  const cacheKey = appTokenCacheKey(companyId, app.appId, owner, repo, permissions);
  const now = Date.now();

  // Refuse, before any secret read or network call, an owner/repo the wire could read
  // differently than the caller's check did (see githubRepoNameProblem).
  if (owner && repo) {
    const problem = githubRepoNameProblem(owner, repo);
    if (problem) {
      logger.warn({ companyId, problem }, "GitHub App installation token refused: owner/repo is not a GitHub name");
      return null;
    }
  }
  const exactReadOnlyPermissions = isReadOnlyRepoPermissions(permissions) ? permissions : null;
  const requireExactScope = Boolean(owner && repo) && exactReadOnlyPermissions !== null;

  const cached = appTokenCache.get(cacheKey);
  if (cached && !isExpired(cached, now)) {
    return {
      token: cached.token,
      scope: "app_installation",
      secretName: app.privateKeySecretName,
      installationId: cached.installationId,
      expiresAt: cached.expiresAt,
    };
  }

  const secret = await withAbort(secrets.getByName(companyId, app.privateKeySecretName), signal);
  if (!secret) return null;

  let privateKey: string;
  try {
    privateKey = await withAbort(secrets.resolveSecretValue(
      companyId,
      secret.id,
      "latest",
      accessContext || signal ? { ...(accessContext ? { accessContext } : {}), ...(signal ? { signal } : {}) } : undefined,
    ), signal);
  } catch {
    logger.warn(
      { companyId, secretName: app.privateKeySecretName },
      "Failed to resolve GitHub App private key secret; falling back to PAT",
    );
    return null;
  }

  if (!privateKey || !privateKey.trim()) {
    logger.warn(
      { companyId, secretName: app.privateKeySecretName },
      "GitHub App private key secret is empty; falling back to PAT",
    );
    return null;
  }

  let jwt: string;
  try {
    jwt = generateAppJWT(privateKey, app.appId);
  } catch {
    logger.warn(
      { companyId, secretName: app.privateKeySecretName },
      "Failed to generate GitHub App JWT (malformed PEM); falling back to PAT",
    );
    return null;
  }

  let installationId: string;
  try {
    if (owner && repo) {
      // Each segment is percent-encoded so the path GitHub routes on is exactly the
      // owner/repo the caller checked: no `?`, `#`, `/` or dot-segment can re-shape it.
      const installation = await ghAppFetch(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
        jwt,
        "GET",
        undefined,
        signal,
      );
      installationId = String(installation.id);
    } else {
      const installations = await ghAppFetch(`/app/installations`, jwt, "GET", undefined, signal);
      if (!installations.length) {
        logger.warn(
          { companyId },
          "No GitHub App installations found; falling back to PAT",
        );
        return null;
      }
      if (installations.length === 1) {
        installationId = String(installations[0].id);
      } else {
        logger.warn(
          { companyId, installationCount: installations.length },
          "Multiple GitHub App installations found without repo context; falling back to PAT",
        );
        return null;
      }
    }
  } catch (err) {
    logger.warn(
      {
        companyId,
        secretName: app.privateKeySecretName,
        error: err instanceof Error ? err.message : "unknown",
      },
      "GitHub App installation resolution failed; falling back to PAT",
    );
    return null;
  }

  // Narrow the minted installation token to the repo the caller was authorized
  // for. Without `repositories` in the mint body GitHub issues an
  // installation-wide token, so the credential would out-reach the repo the
  // request-layer check already granted (owner/repo).
  const mintBody: Record<string, unknown> = {};
  if (permissions) mintBody.permissions = permissions;
  if (owner && repo) mintBody.repositories = [repo];

  let tokenResponse: { token: string; expires_at: string; repositories?: unknown; permissions?: unknown };
  try {
    tokenResponse = await ghAppFetch(
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      jwt,
      "POST",
      Object.keys(mintBody).length > 0 ? mintBody : undefined,
      signal,
    );
  } catch (err) {
    logger.warn(
      {
        companyId,
        secretName: app.privateKeySecretName,
        error: err instanceof Error ? err.message : "unknown",
      },
      "GitHub App installation token minting failed; falling back to PAT",
    );
    return null;
  }

  if (!tokenResponse.token) {
    logger.warn(
      { companyId, secretName: app.privateKeySecretName },
      "GitHub App returned empty token; falling back to PAT",
    );
    return null;
  }

  // A read-only single-repo mint (the writer-Auditor assurance shape) is only as narrow as
  // GitHub actually made it: the response must name exactly the requested repository and
  // exactly the requested permissions, or the token is refused — neither returned nor cached.
  if (
    requireExactScope &&
    !mintResponseMatchesReadOnlyRepo(tokenResponse, owner!, repo!, exactReadOnlyPermissions!)
  ) {
    logger.warn(
      { companyId, secretName: app.privateKeySecretName, owner, repo },
      "GitHub App minted a token whose scope is not exactly the requested read-only single repo; refusing it",
    );
    return null;
  }

  const expiresAt = new Date(tokenResponse.expires_at).getTime();
  const safeExpiresAt = isNaN(expiresAt) ? Date.now() + 60 * 60 * 1000 : expiresAt;
  appTokenCache.set(cacheKey, {
    token: tokenResponse.token,
    installationId,
    expiresAt: safeExpiresAt,
  });

  return {
    token: tokenResponse.token,
    scope: "app_installation",
    secretName: app.privateKeySecretName,
    installationId,
    expiresAt: safeExpiresAt,
  };
}

/**
 * Resolve one PAT arm's secret value, or null when resolution throws. `getByName` still returns
 * a disabled secret (it hides only `deleted`) and `resolveSecretValue` then throws
 * `secret_inactive`, so without this one disabled secret would abort resolution for every repo.
 * Logs the secret NAME only, never the value.
 */
async function resolveTokenSecretFailSoft(
  secrets: Pick<AppInstallationTokenSecrets, "resolveSecretValue">,
  companyId: string,
  secretId: string,
  version: SecretVersionSelector,
  arm: { scope: GitHubTokenScope; secretName: string; projectId?: string },
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return await withAbort(
      secrets.resolveSecretValue(companyId, secretId, version, signal ? { signal } : undefined),
      signal,
    );
  } catch (err) {
    logger.warn(
      { companyId, ...arm, error: err instanceof Error ? err.message : "unknown" },
      "GitHub token secret could not be resolved; skipping to the next candidate",
    );
    return null;
  }
}

export async function resolveGitHubToken(
  db: Db,
  companyId: string,
  signal?: AbortSignal,
): Promise<GitHubTokenResult> {
  signal?.throwIfAborted();
  const secrets = secretService(db);

  const appResult = await resolveAppInstallationToken(
    companyId, secrets, undefined, undefined, undefined, DEFAULT_GITHUB_APP, undefined, signal,
  );
  signal?.throwIfAborted();
  if (appResult) return appResult;

  for (const secretName of GITHUB_TOKEN_SECRET_NAMES) {
    const secret = await withAbort(secrets.getByName(companyId, secretName), signal);
    signal?.throwIfAborted();
    if (!secret) continue;
    const token = await resolveTokenSecretFailSoft(secrets, companyId, secret.id, "latest", {
      scope: "company",
      secretName,
    }, signal);
    signal?.throwIfAborted();
    const trimmed = token?.trim();
    if (trimmed) return { token: trimmed, scope: "company", secretName };
  }
  return { token: null, reason: `No GitHub token resolvable for company ${companyId}` };
}

/**
 * Normalize a workspace repoUrl to lowercase `owner/repo` so rows can be
 * compared exactly, regardless of URL scheme, host, `.git` suffix, trailing
 * slash, or casing. GitHub owner/repo references are case-insensitive.
 *
 * This deliberately ERASES the host: `https://gitlab.example.com/owner/repo`
 * and `https://github.com/owner/repo` normalize to the same string. Callers
 * that depend on that collapse keep using it; any comparison that must not
 * treat those two as the same repository uses {@link parseRepoUrlRef}.
 */
export function normalizeRepoUrl(repoUrl: string): string {
  let normalized = repoUrl.trim();
  normalized = normalized.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, "");
  normalized = normalized.replace(/^[\w.@-]+@[\w.-]+:/, "");
  normalized = normalized.replace(/\/+$/, "");
  normalized = normalized.replace(/\.git$/i, "");
  return normalized.toLowerCase();
}

/** The host a workspace registration must carry to be eligible for a GitHub assurance mint (SUP-23880). */
export const GITHUB_CANONICAL_HOST = "github.com";

/**
 * A workspace repoUrl split into host + `owner/repo` segments WITHOUT erasing
 * host identity — the host-aware counterpart of {@link normalizeRepoUrl}.
 * Casing of owner/repo is preserved as registered; only the host is lowercased
 * (hosts are case-insensitive). The `.git` suffix and trailing slash are part
 * of a clone URL's spelling, not of the repository's identity, so they are
 * stripped from the canonical repo segment.
 */
export interface RepoUrlRef {
  /** Lowercased host as written in the URL; "" for a bare `owner/repo` form with no host at all. */
  host: string;
  /** Owner segment with the casing it was registered with. */
  owner: string;
  /** Repo segment with the casing it was registered with, `.git` suffix and trailing slash stripped. */
  repo: string;
}

/**
 * Parse a workspace repoUrl into {@link RepoUrlRef}. Returns null for anything
 * that is not exactly one host (or none) followed by exactly `owner/repo` —
 * deeper paths, empty segments — so authorization comparisons fail closed
 * instead of half-matching.
 *
 * Only HTTP(S) URLs and the scp-like `user@host:owner/repo` form are supported
 * transports (SUP-23892): any other URI scheme (`file://github.com/…`,
 * `ssh://…`, `ftp://…`) returns null BEFORE the host is considered, so an
 * unsupported transport cannot lend a well-known host's identity — notably
 * GitHub's — to a URL that is not a GitHub workspace URL.
 *
 * The URL form must also read the same under the WHATWG URL parser (the one
 * `fetch`, git's HTTP stack and browsers agree with): its host and path must
 * equal what the pattern read, or the URL is null. Without that, a string such
 * as `https://attacker.example\@github.com/o/r` reads as host `github.com` to
 * the pattern but `attacker.example` to every real client.
 */
export function parseRepoUrlRef(repoUrl: string): RepoUrlRef | null {
  const trimmed = repoUrl.trim();
  if (!trimmed) return null;
  // URL form: http(s)://[userinfo@]host/owner/repo — .git suffix and trailing slash optional.
  // The scheme is pinned to https/http: any other scheme fails closed here rather
  // than parsing into a host that could impersonate a supported one.
  const urlForm =
    /^https?:\/\/(?:[^/@]+@)?([^/?#]+)(\/([^/?#]+)\/([^/?#]+?)(?:\.git)?\/?)$/i.exec(trimmed);
  if (urlForm) {
    let whatwg: URL;
    try {
      whatwg = new URL(trimmed);
    } catch {
      return null;
    }
    // The ref carries the host a real client contacts (WHATWG), and only when the pattern
    // read that same host and path: IDNA-mapped, percent-decoded or tab-stripped hosts and
    // any userinfo that WHATWG reads as a delimiter all disagree here and fail closed.
    if (
      whatwg.host !== urlForm[1]!.toLowerCase() ||
      whatwg.pathname !== urlForm[2] ||
      whatwg.search !== "" ||
      whatwg.hash !== ""
    ) {
      return null;
    }
    return { host: whatwg.host, owner: urlForm[3]!, repo: urlForm[4]! };
  }
  // scp-like form: user@host:owner/repo
  const scpForm = /^[\w.@-]+@([\w.-]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpForm) {
    return { host: scpForm[1]!.toLowerCase(), owner: scpForm[2]!, repo: scpForm[3]! };
  }
  // Bare owner/repo: carries no host, so a caller requiring host identity must fail closed on it.
  const bare = /^([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (bare) {
    return { host: "", owner: bare[1]!, repo: bare[2]! };
  }
  return null;
}

/**
 * The canonical GitHub owner/repo of a workspace registration, or null when the
 * URL is not GitHub-hosted — any host other than exactly `github.com`,
 * including a hostless bare `owner/repo` form, and any URI that places
 * `github.com` after an unsupported transport such as `file://` (the parser
 * refuses unsupported schemes before the host is compared, SUP-23892). The
 * writer-Auditor assurance mint authorizes only against this ref: the
 * request's owner/repo must equal the returned strings exactly, so aliases
 * (different casing, trailing `.git`, URL-form owner, trailing whitespace)
 * refuse instead of normalizing into an authorization match. A ref whose
 * owner/repo is not a wire-safe GitHub name ({@link githubRepoNameProblem}) is
 * null too, so a canonical ref always reaches GitHub byte-for-byte as checked.
 */
export function canonicalGitHubRepoRef(repoUrl: string): RepoUrlRef | null {
  const ref = parseRepoUrlRef(repoUrl);
  if (!ref || ref.host !== GITHUB_CANONICAL_HOST) return null;
  return githubRepoNameProblem(ref.owner, ref.repo) ? null : ref;
}

/** GitHub's own name limits: an account/organization login is at most 39 characters, a repository name at most 100. */
const GITHUB_OWNER_MAX_LENGTH = 39;
const GITHUB_REPO_MAX_LENGTH = 100;

// Control characters, any whitespace, `%` and `\`: every one is read differently by some
// layer between the check and GitHub (WHATWG strips tabs/newlines, decodes `%XX`, treats
// `\` as `/`), and none can appear in a real GitHub owner or repository name.
const UNSAFE_GITHUB_NAME_CHARS = /[\p{Cc}\s%\\]/u;

/**
 * Why `owner`/`repo` cannot be sent to the GitHub API as-is, or null when both are
 * wire-safe: no unsafe character, not a `.`/`..` path segment, and within GitHub's
 * length limits. The message names the segment and rule only, never the value.
 */
function githubRepoNameProblem(owner: string, repo: string): string | null {
  for (const [segment, value, max] of [
    ["owner", owner, GITHUB_OWNER_MAX_LENGTH],
    ["repo", repo, GITHUB_REPO_MAX_LENGTH],
  ] as const) {
    if (value.length > max) return `${segment} exceeds GitHub's ${max}-character limit`;
    if (UNSAFE_GITHUB_NAME_CHARS.test(value)) {
      return `${segment} contains a control character, whitespace, percent sign or backslash`;
    }
    if (value === "." || value === "..") return `${segment} is a dot path segment`;
  }
  return null;
}

/** The read-only single-repository permission set the writer-Auditor assurance mint requests (SUP-23880). */
export const GITHUB_READ_ONLY_REPO_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  contents: "read",
  metadata: "read",
  pull_requests: "read",
});

const GITHUB_LEGACY_READ_ONLY_REPO_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  contents: "read",
  metadata: "read",
});

function permissionsExactlyMatch(permissions: unknown, expected: Readonly<Record<string, string>>): boolean {
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return false;
  const entries = Object.entries(permissions);
  const expectedEntries = Object.entries(expected);
  return (
    entries.length === expectedEntries.length &&
    expectedEntries.every(([name, level]) => (permissions as Record<string, unknown>)[name] === level)
  );
}

/** True for exactly the legacy or assurance read-only permission shape: no other key, no other level. */
function isReadOnlyRepoPermissions(permissions: unknown): boolean {
  return (
    permissionsExactlyMatch(permissions, GITHUB_LEGACY_READ_ONLY_REPO_PERMISSIONS) ||
    permissionsExactlyMatch(permissions, GITHUB_READ_ONLY_REPO_PERMISSIONS)
  );
}

/**
 * True when a mint response grants exactly the read-only single-repo scope requested:
 * one repository whose name and owner/name match (case-insensitively, as GitHub names
 * do) and exactly {@link GITHUB_READ_ONLY_REPO_PERMISSIONS}. A missing field is a mismatch.
 */
function mintResponseMatchesReadOnlyRepo(
  response: { repositories?: unknown; permissions?: unknown },
  owner: string,
  repo: string,
  requestedPermissions: Readonly<Record<string, unknown>>,
): boolean {
  const repositories = response.repositories;
  if (!Array.isArray(repositories) || repositories.length !== 1) return false;
  const granted = repositories[0] as { name?: unknown; full_name?: unknown } | null;
  if (typeof granted?.name !== "string" || typeof granted.full_name !== "string") return false;
  if (granted.name.toLowerCase() !== repo.toLowerCase()) return false;
  if (granted.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return false;
  return permissionsExactlyMatch(response.permissions, requestedPermissions as Readonly<Record<string, string>>);
}

export async function resolveGitHubTokenCandidatesForRepo(
  db: Db,
  companyId: string,
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<GitHubTokenResolution[]> {
  signal?.throwIfAborted();
  const secrets = secretService(db);
  const normalizedRepo = normalizeRepoUrl(`${owner}/${repo}`);

  const candidates: GitHubTokenResolution[] = [];
  const seenTokens = new Set<string>();

  const appResult = await resolveAppInstallationToken(
    companyId, secrets, owner, repo, undefined, DEFAULT_GITHUB_APP, undefined, signal,
  );
  signal?.throwIfAborted();
  if (appResult) {
    candidates.push(appResult);
    seenTokens.add(appResult.token);
  }

  const projectRows = await db
    .select({
      id: projectWorkspaces.id,
      projectId: projectWorkspaces.projectId,
      repoUrl: projectWorkspaces.repoUrl,
      projectEnv: projects.env,
    })
    .from(projectWorkspaces)
    .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
    .where(eq(projectWorkspaces.companyId, companyId));

  signal?.throwIfAborted();
  for (const row of projectRows) {
    if (typeof row.repoUrl !== "string") continue;
    if (normalizeRepoUrl(row.repoUrl) !== normalizedRepo) continue;
    const projectEnv = row.projectEnv as Record<string, unknown> | null;
    if (!projectEnv) continue;
    for (const key of GITHUB_TOKEN_SECRET_NAMES) {
      const binding = projectEnv[key];
      if (!binding || typeof binding !== "object") continue;
      const ref = binding as { type?: unknown; secretId?: unknown; version?: unknown };
      if (ref.type !== "secret_ref") continue;
      if (typeof ref.secretId !== "string") continue;
      const version: SecretVersionSelector = typeof ref.version === "number" ? ref.version : "latest";
      const token = await resolveTokenSecretFailSoft(secrets, companyId, ref.secretId, version, {
        scope: "project_env",
        secretName: key,
        projectId: row.projectId,
      }, signal);
      signal?.throwIfAborted();
      const trimmed = token?.trim();
      if (!trimmed) continue;
      if (seenTokens.has(trimmed)) continue;
      seenTokens.add(trimmed);
      candidates.push({ token: trimmed, scope: "project_env", secretName: key });
    }
  }

  for (const secretName of GITHUB_TOKEN_SECRET_NAMES) {
    const secret = await withAbort(secrets.getByName(companyId, secretName), signal);
    signal?.throwIfAborted();
    if (!secret) continue;
    const token = await resolveTokenSecretFailSoft(secrets, companyId, secret.id, "latest", {
      scope: "company",
      secretName,
    }, signal);
    signal?.throwIfAborted();
    const trimmed = token?.trim();
    if (!trimmed) continue;
    if (seenTokens.has(trimmed)) continue;
    seenTokens.add(trimmed);
    candidates.push({ token: trimmed, scope: "company", secretName });
  }

  return candidates;
}

/**
 * The control plane's own GitHub App installation token (the `tea-core` App, DEFAULT_GITHUB_APP) and
 * nothing else. Used where only that identity's write is honoured downstream (a commit status
 * scripts/ci/check-paperclip-approved.sh accepts from creator 317012809): there is deliberately no
 * PAT, project-env or fleet fallback, because a write by any other credential is rejected by CI and
 * would leave a release that looks done and is not.
 */
export async function resolveControlPlaneGitHubToken(
  db: Db,
  companyId: string,
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<GitHubTokenResolution | null> {
  return resolveAppInstallationToken(companyId, secretService(db), owner, repo, undefined, DEFAULT_GITHUB_APP, undefined, signal);
}

export async function resolveGitHubTokenForRepo(
  db: Db,
  companyId: string,
  owner: string,
  repo: string,
): Promise<GitHubTokenResult> {
  const candidates = await resolveGitHubTokenCandidatesForRepo(db, companyId, owner, repo);
  if (candidates.length > 0) {
    return candidates[0]!;
  }

  const normalizedRepo = normalizeRepoUrl(`${owner}/${repo}`);
  const projectRows = await db
    .select({ repoUrl: projectWorkspaces.repoUrl })
    .from(projectWorkspaces)
    .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
    .where(eq(projectWorkspaces.companyId, companyId));

  const hasExactMatch = projectRows.some(
    (row) => typeof row.repoUrl === "string" && normalizeRepoUrl(row.repoUrl) === normalizedRepo,
  );

  if (hasExactMatch) {
    return { token: null, reason: `No GitHub token bound to project for ${owner}/${repo}` };
  }
  return {
    token: null,
    reason: `No GitHub token resolvable for ${owner}/${repo} (repo not found at company or project scope)`,
  };
}
