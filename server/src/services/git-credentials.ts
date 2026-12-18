import {
  companySecrets,
  heartbeatRuns,
  issues,
  companyMemberships,
  connectionGrantDelegations,
  connectionGrants,
  toolConnectionInstalls,
  toolConnections,
  userSecretDefinitions,
  type Db,
} from "@paperclipai/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { GITHUB_APP_PRIVATE_KEY_SECRET_NAME, resolveAppInstallationToken } from "./github-credential.js";
import { ghFetch, isGitHubDotCom } from "./github-fetch.js";
import { secretService } from "./secrets.js";
import { toolAccessService } from "./tool-access.js";
import { sharedAgentGrantIds } from "./tool-access/connections/agent-grant.js";

/**
 * Server-side git credentials for managed project checkouts and execution-workspace base
 * refreshes. Resolution prefers the GitHub App installation token scoped to the remote's
 * owner/repo, then company secrets under the well-known names below (the same convention the
 * GitHub external-object provider reads), falling through any candidate GitHub rejects
 * (401/403), then the server env; the winner is turned into a git invocation that
 * authenticates clone/fetch against github.com over HTTPS without ever placing the token in
 * argv, URLs, or on disk.
 *
 * The provider factory is deliberately the single seam for future credential sources (for
 * example a brokered GitHub connection): swap the factory, keep every call site unchanged.
 */

/** Company-secret names probed for a GitHub token, in priority order. */
export const DEFAULT_GITHUB_TOKEN_SECRET_NAMES = ["GITHUB_TOKEN", "GH_TOKEN", "PAPERCLIP_GITHUB_TOKEN"] as const;

/** Env var the credential helper reads the token from; never appears in argv. */
export const GIT_CREDENTIAL_TOKEN_ENV_KEY = "PAPERCLIP_GIT_TOKEN";

/**
 * Opt-in for upstream's managed run-identity GitHub projection (#13005). The fork runs local
 * and SSH lanes in host mode (fold decision D1) with managed execution off (D2 i): the fleet
 * GitHub App broker, not an OAuth account, is what signs the fork's git operations. The gate is
 * driver-aware (`forkForcesHostGitHub`): local and SSH runs stay in host mode behind this flag
 * so a half-configured managed connection cannot silently strip host credentials from a run,
 * while sandbox-class drivers keep upstream semantics.
 */
export const GITHUB_MANAGED_EXECUTION_FLAG = "PAPERCLIP_GITHUB_MANAGED_EXECUTION";

function managedExecutionEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[GITHUB_MANAGED_EXECUTION_FLAG]?.trim().toLowerCase() === "on";
}

/**
 * Fold decision D1: local and SSH runs, and an absent driver (which is local), are always host
 * mode unless PAPERCLIP_GITHUB_MANAGED_EXECUTION=on. Sandbox, plugin and kubernetes drivers keep
 * upstream #13005 semantics. `driver` is the ENVIRONMENT driver (environments.driver), never
 * heartbeat_runs.driver_kind.
 */
export function forkForcesHostGitHub(
  driver: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const d = driver ?? "local";
  return (d === "local" || d === "ssh") && !managedExecutionEnabled(env);
}

// `!`-prefixed helpers run via `sh -c` with the credential action appended as "$1". Only the
// `get` action answers; store/erase drain stdin and exit 0 silently. `x-access-token`
// authenticates classic PATs, fine-grained PATs, and GitHub App installation tokens alike.
//
// The helper re-validates the credential request from its stdin description and answers only
// for `protocol=https` + `host=github.com`/`www.github.com`. The pre-invocation URL check
// runs before git applies configuration like repository-local `url.<base>.insteadOf`
// rewrites, so a rewritten remote could otherwise request the token for an arbitrary host.
// The helper is additionally installed URL-scoped (`credential.https://github.com.helper`)
// so git does not consult it for other hosts in the first place — two independent gates.
const GIT_CREDENTIAL_HELPER =
  `!f() { ok=; proto=; while IFS= read -r l && [ -n "$l" ]; do case "$l" in host=github.com|host=www.github.com) ok=1;; protocol=https) proto=1;; esac; done; if [ "$1" = get ] && [ -n "$ok" ] && [ -n "$proto" ]; then printf 'username=x-access-token\\npassword=%s\\n' "$PAPERCLIP_GIT_TOKEN"; fi; }; f`;

export type GitCredential = {
  token: string;
  source: "managed_connection" | "app_installation" | "company_secret" | "server_env";
  /** The secret name the token came from; null for a server-environment or managed-connection token. */
  secretName: string | null;
  githubIdentity?: { userId: string; login: string };
  identitySource?: "personal" | "dedicated";
  connectionId?: string;
  grantId?: string;
};

/** A prepared, credential-bearing git invocation: config args plus the env that carries the token. */
export type GitAuthInvocation = {
  configArgs: string[];
  env: Record<string, string>;
  source: GitCredential["source"];
  secretName: string | null;
};

/**
 * Resolve auth for one remote URL. Returns null when the URL is out of scope (non-GitHub, or
 * already credentialed) or when no token is available — callers then run git with ambient
 * behavior, exactly as before this module existed. GitHub SSH remotes are in scope: the
 * invocation rewrites them to HTTPS via `url.<base>.insteadOf`.
 */
export type GitRemoteAuthProvider = (remoteUrl: string) => Promise<GitAuthInvocation | null>;

/**
 * True only for `https://github.com/...` (or `www.`) URLs without inline userinfo. GHES and
 * other hosts are out of scope for now — sending a github.com token to an arbitrary host
 * would leak it, and an operator's inline URL credential must never be overridden.
 */
export function isGitHubHttpsRemoteUrl(remoteUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return isGitHubDotCom(parsed.hostname);
}

function isSupportedGitHubRemoteUrl(remoteUrl: string): boolean {
  if (isGitHubHttpsRemoteUrl(remoteUrl)) return true;
  if (/^git@(?:www\.)?github\.com:[^\s]+$/i.test(remoteUrl)) return true;
  try {
    const parsed = new URL(remoteUrl);
    return parsed.protocol === "ssh:" && parsed.username === "git" && !parsed.password && isGitHubDotCom(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Mask credential material embedded in URLs so it never reaches warnings, run errors, or
 * persisted payloads: userinfo on any scheme (`https://user:token@host`,
 * `ssh://user:pass@host`) and the entire query string of any URL (`?access_token=…` and
 * every other parameter — masked wholesale rather than by an inevitably incomplete
 * parameter-name list). Scp-style remotes (`git@host:path`) carry no password and are left
 * alone.
 */
export function scrubGitCredentialText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s"'?]*)\?[^\s"']*/gi, "$1?***");
}

export function buildGitAuthInvocation(credential: GitCredential): GitAuthInvocation {
  const identity = credential.githubIdentity;
  const noreplyEmail = identity ? `${identity.userId}+${identity.login}@users.noreply.github.com` : null;
  const configEntries = [
    ["credential.helper", ""],
    ["credential.https://github.com.helper", GIT_CREDENTIAL_HELPER],
    ["credential.https://www.github.com.helper", GIT_CREDENTIAL_HELPER],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["url.https://github.com/.insteadOf", "git@www.github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@www.github.com/"],
    ...(identity ? [
      ["user.name", identity.login],
      ["user.email", noreplyEmail!],
    ] : []),
  ];
  return {
    // The leading empty helper clears ambient helpers (gh, osxkeychain, credential-store) so
    // they neither outrank the resolved token nor receive store/erase callbacks for it. The
    // token helper is installed URL-scoped: git consults it only for credential requests
    // whose context matches github.com over https, so an `insteadOf`-rewritten remote never
    // reaches it (and the helper itself re-checks the request host — see above).
    configArgs: [
      "-c", "credential.helper=",
      "-c", `credential.https://github.com.helper=${GIT_CREDENTIAL_HELPER}`,
      "-c", `credential.https://www.github.com.helper=${GIT_CREDENTIAL_HELPER}`,
    ],
    env: {
      [GIT_CREDENTIAL_TOKEN_ENV_KEY]: credential.token,
      GH_TOKEN: credential.token,
      GITHUB_TOKEN: credential.token,
      GIT_TERMINAL_PROMPT: "0",
      ...(identity ? {
        GIT_AUTHOR_NAME: identity.login,
        GIT_AUTHOR_EMAIL: noreplyEmail!,
        GIT_COMMITTER_NAME: identity.login,
        GIT_COMMITTER_EMAIL: noreplyEmail!,
      } : {}),
      GIT_CONFIG_COUNT: String(configEntries.length),
      ...Object.fromEntries(configEntries.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ])),
    },
    source: credential.source,
    secretName: credential.secretName,
  };
}

const GIT_AUTH_FAILURE_PATTERN =
  /authentication failed|could not read username|could not read password|invalid username or password|terminal prompts disabled|repository not found|not accessible|permission denied|HTTP 40[13]|The requested URL returned error: 40[13]/i;

/**
 * Turn a failed git network operation into an actionable suffix for the error message.
 * Returns null when the failure does not look auth-related — a credential that was merely
 * present during an unrelated failure (network outage, target-path collision) must not be
 * blamed for it.
 */
export function describeGitAuthFailure(input: {
  error: string;
  used: { source: GitCredential["source"]; secretName: string | null } | null;
}): string | null {
  if (!GIT_AUTH_FAILURE_PATTERN.test(input.error)) {
    return null;
  }
  if (input.used) {
    const label =
      input.used.source === "app_installation"
        ? "the GitHub App installation credential"
        : input.used.secretName
          ? `the ${input.used.secretName} company-secret GitHub credential`
          : input.used.source === "managed_connection"
            ? "the resolved GitHub connection"
            : "the server-environment GitHub credential";
    return `The operation authenticated with ${label}, which was rejected or lacks access to this repository.`;
  }
  return "No GitHub credential is configured — add a GITHUB_TOKEN or GH_TOKEN company secret in Settings → Secrets, or configure a local checkout cwd for this project workspace.";
}

type SecretServiceLike = ReturnType<typeof secretService>;

type GitCredentialSecretsDeps = {
  getByName: (
    companyId: string,
    name: string,
  ) => Promise<{ id: string } | null | undefined> | ReturnType<SecretServiceLike["getByName"]>;
  resolveSecretValue: SecretServiceLike["resolveSecretValue"];
  resolveUserSecretValue?: SecretServiceLike["resolveUserSecretValue"];
};

export type GitHubApiCredentialSource = "managed_connection" | "company_secret" | "server_env";

export type GitHubApiCredential = {
  token: string;
  source: GitHubApiCredentialSource;
  /** The company-secret name the token came from; null for a server-environment token. */
  secretName: string | null;
};

/**
 * Resolve a GitHub API credential for company-scoped, non-run work (for example the
 * external-object refresh sweep, which has no agent or responsible-user context).
 *
 * This is the background-safe subset of the git credential order: it reads a company
 * secret by well-known name, then the server process environment (`GITHUB_TOKEN`/`GH_TOKEN`)
 * that self-hosted operators already set for Git. It deliberately cannot resolve a managed
 * GitHub connection, because every managed grant is scoped to one agent or one person and a
 * background sweep has neither. Callers that have a run context must use
 * `createGitRemoteAuthProvider`/`resolveManagedGitHubCredential` instead so the managed
 * identity and its consent boundary are honored.
 *
 * The `source` matters to callers that show company data. A server-environment token is
 * instance-wide, so it can see repositories the company cannot. A caller must treat a
 * `server_env` token differently from a `company_secret` token and keep it away from
 * private repositories. Without any credential a caller runs anonymous, and anonymous
 * GitHub requests are capped at 60/hour, so a busy company is rate-limited into
 * misleading failures.
 */
export async function resolveGitHubApiCredential(
  db: Db,
  companyId: string,
  opts: { secretNames?: readonly string[]; env?: NodeJS.ProcessEnv; secrets?: GitCredentialSecretsDeps } = {},
): Promise<GitHubApiCredential | null> {
  const secrets = opts.secrets ?? secretService(db);
  for (const secretName of opts.secretNames ?? DEFAULT_GITHUB_TOKEN_SECRET_NAMES) {
    const secret = await Promise.resolve(secrets.getByName(companyId, secretName)).catch(() => null);
    if (!secret) continue;
    const token = await secrets
      .resolveSecretValue(companyId, secret.id, "latest")
      .then((value) => value.trim())
      .catch(() => "");
    if (token) return { token, source: "company_secret", secretName };
  }
  const env = opts.env ?? process.env;
  const envToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || "";
  return envToken ? { token: envToken, source: "server_env", secretName: null } : null;
}

/**
 * Parse `owner`/`repo` from a GitHub remote URL (only called after
 * `isSupportedGitHubRemoteUrl` has gated it): the first two pathname segments, trailing `.git`
 * dropped. Null when the URL carries no owner/repo path.
 *
 * scp-style `git@github.com:owner/repo(.git)` has no URL form, so it is parsed directly.
 * Without that it resolved unscoped: no per-repo 401/403 probe, so the SUP-13224 fall-through
 * to the next candidate never ran and the first token found won for every SSH remote.
 */
function parseOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const scp = /^git@(?:www\.)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl);
  if (scp) return { owner: scp[1]!, repo: scp[2]! };
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  let repo = segments[1] ?? "";
  if (repo.endsWith(".git")) repo = repo.slice(0, -".git".length);
  const owner = segments[0] ?? "";
  return owner && repo ? { owner, repo } : null;
}

/**
 * Probe whether a candidate token is usable for one repo via the GitHub API. Only an
 * explicit 401/403 rejection counts: any other outcome (200/404/429/5xx) leaves the real
 * decision to git itself.
 */
async function probeGitHubTokenUsable(token: string, owner: string, repo: string): Promise<boolean> {
  const response = await ghFetch(`https://api.github.com/repos/${owner}/${repo}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "paperclip-workspace-git",
      "x-github-api-version": "2022-11-28",
      authorization: `Bearer ${token}`,
    },
  });
  return response.status !== 401 && response.status !== 403;
}

/**
 * Build the credential provider for one run. Resolution order: the managed GitHub identity
 * resolver — a configured managed identity fails closed instead of falling through to legacy
 * credentials — then the GitHub App installation token scoped to the remote's owner/repo,
 * then company secrets by well-known name, falling through any candidate GitHub rejects
 * (401/403), then the server process env (`GITHUB_TOKEN`/`GH_TOKEN`) for self-hosted
 * operators, then null. The managed-identity lookup runs at most once per provider instance;
 * the legacy chain is memoized per owner/repo, so one run performs at most one credential
 * resolution (and writes at most one audit event) per repository no matter how many git
 * operations it authenticates. Host mode (`forkForcesHostGitHub` on context.environmentDriver)
 * skips the run-identity projection.
 */
export function createIssueGitRemoteAuthProvider(db: Db, companyId: string, issueId: string,
  create: typeof createGitRemoteAuthProvider = createGitRemoteAuthProvider): GitRemoteAuthProvider {
  let provider: Promise<GitRemoteAuthProvider> | null = null;
  return async (remoteUrl: string) => {
    provider ??= db.select({ responsibleUserId: issues.responsibleUserId, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .then(([issue]) => create(db, companyId, {
        issueId, responsibleUserId: issue?.responsibleUserId ?? null, agentId: issue?.assigneeAgentId ?? null,
      }));
    return (await provider)(remoteUrl);
  };
}

export function createGitRemoteAuthProvider(
  db: Db,
  companyId: string,
  context?: {
    issueId?: string | null;
    heartbeatRunId?: string | null;
    responsibleUserId?: string | null;
    agentId?: string | null;
    /**
     * Environment driver of the run this provider serves (fold decision D1). Absent = local =
     * host mode. Run-bearing callers MUST pass it; fork-github-host-gate-guard.test.ts enforces that.
     */
    environmentDriver?: string | null;
    purpose?: "workspace_prepare";
  },
  deps?: {
    secrets?: GitCredentialSecretsDeps;
    env?: NodeJS.ProcessEnv;
    secretNames?: readonly string[];
    /** Probe a candidate token against the repo; true = accept/usable. */
    probeToken?: (token: string, owner: string, repo: string) => Promise<boolean>;
  },
): GitRemoteAuthProvider {
  const secrets: GitCredentialSecretsDeps = deps?.secrets ?? secretService(db);
  const env = deps?.env ?? process.env;
  const hostGitHub = forkForcesHostGitHub(context?.environmentDriver, env);
  const secretNames = deps?.secretNames ?? DEFAULT_GITHUB_TOKEN_SECRET_NAMES;
  const probeToken = deps?.probeToken ?? probeGitHubTokenUsable;
  const accessContext = {
    consumerType: "system",
    consumerId: "workspace-git-credential",
    actorType: "system",
    issueId: context?.issueId ?? null,
    heartbeatRunId: context?.heartbeatRunId ?? null,
    responsibleUserId: context?.responsibleUserId ?? null,
  } as const;
  const credentialPromises = new Map<string, Promise<GitCredential | null>>();
  // The managed-identity selection is run-scoped, not repo-scoped: resolve it once per provider
  // so a run performs at most one managed lookup (and at most one OAuth refresh).
  let managedPromise: ReturnType<typeof resolveManagedGitHubCredential> | null = null;

  const resolveCredential = async (owner?: string, repo?: string): Promise<GitCredential | null> => {
    // Probe each candidate in order. Only an explicit GitHub rejection (401/403) moves on to
    // the next candidate; any other outcome (200/404/429/5xx, or a probe that throws) accepts
    // the candidate and lets git make the real decision.
    const acceptIfUsable = async (token: string): Promise<boolean> =>
      owner && repo ? probeToken(token, owner, repo).catch(() => true) : true;

    // Unit callers historically pass a null DB through the typed test seam. Production
    // always supplies a real DB and therefore always checks managed identities before
    // considering the App installation, legacy secrets, or process environment credentials.
    // Only an explicitly configured managed identity (a GitHub tool connection installed for
    // the company or this agent) takes this branch, and it fails closed.
    //
    // `requireEnabledConnection` is the fork's defence in depth (fold decision D1), scoped to
    // THIS git provider and no other consumer: a disabled or non-active GitHub connection must
    // not count as a managed identity here, because `configured: true` with no usable credential
    // throws two lines below and would take every git call in a host-mode run offline on one
    // stale connection row instead of falling through to the App installation token, company
    // secrets and the server env. `resolveGitHubOperationCredentials`, the tool gateway and
    // connection intents deliberately do NOT set it: upstream #13005/#13022 require a revoked or
    // disabled dedicated identity to fail closed there rather than substitute a personal one.
    //
    // In host mode (fold decision D1-b, amends invariant I2) the managed arm is skipped, so an
    // installed GitHub connection never signs, or takes offline, server-side git for a
    // local/SSH run; "managed identity first, fail closed" holds for sandbox drivers and the opt-in.
    managedPromise ??= db && !hostGitHub
      ? resolveManagedGitHubCredential(db, secrets, companyId, { ...(context ?? {}), requireEnabledConnection: true })
      : Promise.resolve({ configured: false as const });
    const managed = await managedPromise;
    if (managed.configured) {
      if (!managed.credential) throw new Error(managed.error ?? "Managed GitHub connection is unavailable");
      return managed.credential;
    }

    // App installation first: a scoped installation token must beat any company PAT, so a
    // dead company secret can no longer shadow a healthy installation.
    const appResult = await resolveAppInstallationToken(companyId, secrets, owner, repo, accessContext).catch(
      () => null,
    );
    if (appResult && (await acceptIfUsable(appResult.token))) {
      return {
        token: appResult.token,
        source: "app_installation",
        secretName: GITHUB_APP_PRIVATE_KEY_SECRET_NAME,
      };
    }

    for (const secretName of secretNames) {
      const secret = await Promise.resolve(secrets.getByName(companyId, secretName)).catch(() => null);
      if (!secret) continue;
      // A resolution failure (inactive secret, provider outage) records its own failure audit
      // event; fall through to the next source instead of failing the whole git operation here.
      const token = await secrets
        .resolveSecretValue(companyId, secret.id, "latest", { accessContext })
        .then((value) => value.trim())
        .catch(() => "");
      if (!token) continue;
      if (await acceptIfUsable(token)) return { token, source: "company_secret", secretName };
    }

    const envToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || "";
    if (envToken) return { token: envToken, source: "server_env", secretName: null };
    return null;
  };

  return async (remoteUrl: string) => {
    if (!isSupportedGitHubRemoteUrl(remoteUrl)) return null;
    // SUP-13224: every resolution is scoped to the remote's owner/repo and memoized per
    // owner/repo, so the 401/403 probe fall-through picks a token that actually works for
    // THIS repository instead of reusing the first token the run happened to resolve.
    const ownerRepo = parseOwnerRepo(remoteUrl);
    const key = ownerRepo ? `${ownerRepo.owner}/${ownerRepo.repo}` : "unscoped";
    const resolveScopedCredential = (): Promise<GitCredential | null> => {
      let scoped = credentialPromises.get(key);
      if (!scoped) {
        scoped = resolveCredential(ownerRepo?.owner, ownerRepo?.repo);
        credentialPromises.set(key, scoped);
      }
      return scoped;
    };

    // Upstream #13005 projects the run's managed GitHub identity here and, when that
    // identity is configured but unusable, hands git a deliberately anonymous invocation.
    // The fork runs local and SSH lanes in host mode (fold decision D1) with managed
    // execution off (D2 i), so that branch is opt-in: without the opt-in a stale or broken
    // managed connection would strip host credentials from every git call in the run
    // instead of falling through to the App installation token, company secrets and the
    // server env. Host mode is `forkForcesHostGitHub` on the environment driver: local/SSH/absent
    // driver unless PAPERCLIP_GITHUB_MANAGED_EXECUTION=on; sandbox-class drivers take
    // upstream semantics.
    if (!hostGitHub && db && context?.heartbeatRunId && context.agentId) {
      const [run] = await db.select({ contextId: heartbeatRuns.activeIdentityContextId }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, context.heartbeatRunId), eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, context.agentId),
      ));
      if (run?.contextId) {
        const {
          resolveGitHubOperationCredentials,
          resolveGitHubWorkspacePrepareCredentials,
        } = await import("./github-operation-credentials.js");
        const result =
          context.purpose === "workspace_prepare"
            ? await resolveGitHubWorkspacePrepareCredentials(db, {
                companyId,
                runId: context.heartbeatRunId,
                agentId: context.agentId,
                remoteUrl,
              })
            : await resolveGitHubOperationCredentials(db, {
                companyId,
                runId: context.heartbeatRunId,
                agentId: context.agentId,
              });
        if (result.status === "absent") {
          // No managed identity at all: fall back to the fork's owner/repo-scoped chain
          // (App installation -> company secrets -> server env) rather than an unscoped one.
          const credential = await resolveScopedCredential();
          return credential ? buildGitAuthInvocation(credential) : null;
        }
        const anonymous = buildGitAuthInvocation({ token: "", source: "managed_connection", secretName: null });
        return { ...anonymous, env: {
          ...anonymous.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: "", GIT_AUTHOR_EMAIL: "", GIT_COMMITTER_NAME: "", GIT_COMMITTER_EMAIL: "",
          ...result.env,
        } };
      }
    }
    const credential = await resolveScopedCredential();
    if (!credential) return null;
    return buildGitAuthInvocation(credential);
  };
}

export async function resolveManagedGitHubIdentitySelection(
  db: Db,
  companyId: string,
  context: {
    responsibleUserId?: string | null;
    agentId?: string | null;
    allowStandingDelegation?: boolean;
    excludeGrantId?: string;
    /**
     * Fork-only, opt-in per caller (fold decision D1): drop disabled/non-active connections from
     * the candidate set so they cannot report `configured: true`. Set ONLY by the git provider in
     * `createGitRemoteAuthProvider`, where a configured-but-unusable managed identity throws and
     * kills the whole git operation. Upstream #13005/#13022 removed this predicate on purpose:
     * without it a revoked or disabled DEDICATED connection stays in the set, keeps
     * `identitySource: "dedicated"` and fails closed instead of silently substituting the
     * responsible person's personal credential. Every other consumer must leave it unset.
     */
    requireEnabledConnection?: boolean;
    explicitGrantId?: string;
  },
): Promise<{
  configured: boolean;
  identitySource?: "personal" | "dedicated";
  grant?: typeof connectionGrants.$inferSelect;
  error?: string;
}> {
  const connections = await db.select().from(toolConnections).where(and(
    eq(toolConnections.companyId, companyId),
    ...(context.requireEnabledConnection
      ? [eq(toolConnections.enabled, true), eq(toolConnections.status, "active")]
      : []),
    or(
      sql`${toolConnections.config}->'sourceTemplateKey' = '"github"'::jsonb`,
      sql`${toolConnections.transportConfig}->'sourceTemplateKey' = '"github"'::jsonb`,
    ),
  ));
  const githubConnections = connections.filter((connection) => {
    const config = connection.config && typeof connection.config === "object" ? connection.config as Record<string, unknown> : {};
    const transportConfig = connection.transportConfig && typeof connection.transportConfig === "object"
      ? connection.transportConfig as Record<string, unknown>
      : {};
    return config.sourceTemplateKey === "github" || transportConfig.sourceTemplateKey === "github";
  });
  if (githubConnections.length === 0) return { configured: false };

  const connectionIds = githubConnections.map((connection) => connection.id);
  const installs = await db.select().from(toolConnectionInstalls).where(and(
    eq(toolConnectionInstalls.companyId, companyId),
    inArray(toolConnectionInstalls.connectionId, connectionIds),
  ));
  const sharedGrants = context.agentId
    ? await sharedAgentGrantIds(db, companyId, context.agentId, githubConnections
      .filter((connection) => connection.credentialPolicy === "per_agent").map((connection) => connection.id))
    : new Map<string, string>();
  const sharedConnectionIds = new Set(sharedGrants.values());
  const eligibleConnectionIds = new Set(githubConnections.filter((connection) => sharedConnectionIds.has(connection.id)
    || installs.some((install) =>
      install.connectionId === connection.id && (
        (install.targetType === "company" && install.targetId === companyId)
        || (install.targetType === "agent" && install.targetId === context.agentId)
      )
    )).map((connection) => connection.id));
  // A GitHub connection installed only for another agent is not configured for
  // this run. Treating the company-wide connection as configured here would
  // make unrelated agents fail before their adapter starts and would also
  // suppress their otherwise-eligible legacy credential fallback.
  if (eligibleConnectionIds.size === 0) return { configured: false };
  const grants = await db.select().from(connectionGrants).where(and(
    eq(connectionGrants.companyId, companyId),
    inArray(connectionGrants.connectionId, [...eligibleConnectionIds]),
    context.explicitGrantId ? eq(connectionGrants.id, context.explicitGrantId) : undefined,
    or(eq(connectionGrants.kind, "agent"), eq(connectionGrants.kind, "user")),
  ));
  const ownDedicated = context.agentId
    ? grants.filter((grant) => grant.kind === "agent" && grant.subjectAgentId === context.agentId)
    : [];
  const sharedDedicated = ownDedicated.length > 0 || !context.agentId
    ? []
    : grants.filter((grant) => grant.kind === "agent" && sharedGrants.has(grant.id));
  const liveSharedDedicated = sharedDedicated.filter((grant) => grant.status === "active");
  const dedicated = ownDedicated.length > 0
    ? ownDedicated
    : liveSharedDedicated.length > 0 ? liveSharedDedicated : sharedDedicated;
  // Connections are already restricted above to the owner-selected install
  // targets. Within that consent boundary the server-resolved responsible user
  // is authoritative; standing delegation is only an ownerless-run fallback.
  const personal = context.responsibleUserId
    ? grants.filter((grant) => grant.kind === "user" && grant.subjectUserId === context.responsibleUserId)
    : [];
  const delegated = context.allowStandingDelegation !== false && !context.responsibleUserId && context.agentId
    ? await db.select({ grantId: connectionGrantDelegations.grantId }).from(connectionGrantDelegations).where(and(
        eq(connectionGrantDelegations.companyId, companyId),
        eq(connectionGrantDelegations.agentId, context.agentId),
        inArray(connectionGrantDelegations.grantId, grants.map((grant) => grant.id)),
      )).then((rows) => {
        const delegatedIds = new Set(rows.map((row) => row.grantId));
        return grants.filter((grant) => grant.kind === "user" && delegatedIds.has(grant.id));
      })
    : [];
  const candidates = dedicated.length > 0 ? dedicated : personal.length > 0 ? personal : delegated;
  const identitySource = dedicated.length > 0 ? "dedicated" as const : "personal" as const;
  // Reconnecting can create another connection/grant for the same GitHub
  // account. Ambiguity is about provider identities, not the number of rows.
  // Only trust GitHub's stable account ID; equal logins or missing metadata
  // cannot establish that two grants belong to the same person.
  const githubUserIds = candidates.map((candidate) => candidate.providerTenant?.github?.userId?.trim());
  if (candidates.length === 0 || (candidates.length > 1 && (
    githubUserIds.some((id) => !id) || new Set(githubUserIds).size !== 1
  ))) {
    return {
      configured: true, identitySource,
      error: candidates.length === 0
        ? "No managed GitHub identity is available for this run"
        : "More than one managed GitHub identity matches this run",
    };
  }
  const credentialIds = candidates.flatMap((grant) => grant.credentialSecretRefs
    .filter((ref) => ref.configPath === "oauth.access_token").map((ref) => ref.secretId));
  const credentialRecords = candidates.length > 1 && credentialIds.length > 0
    ? await db.select({
        id: companySecrets.id, status: companySecrets.status, deletedAt: companySecrets.deletedAt,
        scope: companySecrets.scope, ownerUserId: companySecrets.ownerUserId,
        definitionStatus: userSecretDefinitions.status, definitionDeletedAt: userSecretDefinitions.deletedAt,
      }).from(companySecrets).leftJoin(userSecretDefinitions, and(
        eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId),
        eq(userSecretDefinitions.companyId, companyId),
      )).where(and(
        eq(companySecrets.companyId, companyId), inArray(companySecrets.id, credentialIds),
      ))
    : [];
  const hasCredentialRecord = (grant: typeof connectionGrants.$inferSelect) => {
    if (candidates.length === 1) return true;
    const github = grant.providerTenant?.github;
    const ref = grant.credentialSecretRefs.find((ref) => ref.configPath === "oauth.access_token");
    return Boolean(github && github.installationCount > 0 && github.repositoryCount > 0 && ref
      && credentialRecords.some((secret) => secret.id === ref.secretId
        && secret.status === "active" && !secret.deletedAt
        && (grant.kind === "user"
          ? secret.scope === "user" && secret.ownerUserId === grant.subjectUserId
            && secret.definitionStatus === "active" && !secret.definitionDeletedAt
          : secret.scope === "company")));
  };
  const isAvailable = (grant: typeof connectionGrants.$inferSelect) =>
    grant.status === "active" && hasCredentialRecord(grant) && githubConnections.some((connection) =>
      connection.id === grant.connectionId && connection.enabled && connection.status === "active",
    );
  // Prefer an available, healthy authorization for this account, then the newest
  // connection grant. Do not rank by updatedAt: refreshes/webhooks change it.
  // Select one grant, preserving its credential and connection policy intact.
  const healthRank = (candidate: typeof connectionGrants.$inferSelect) => {
    const health = githubConnections.find((connection) => connection.id === candidate.connectionId)?.healthStatus;
    return health === "ok" || health === "healthy" ? 2 : health === "unknown" ? 1 : 0;
  };
  const grant = candidates.filter((candidate) => candidate.id !== context.excludeGrantId).sort((a, b) =>
    Number(isAvailable(b)) - Number(isAvailable(a))
    || healthRank(b) - healthRank(a)
    || b.createdAt.getTime() - a.createdAt.getTime()
    || a.id.localeCompare(b.id),
  )[0]!;
  if (!grant) return { configured: true, identitySource, error: "No alternative managed GitHub authorization is available" };
  const connection = githubConnections.find((candidate) => candidate.id === grant.connectionId);
  if (!connection?.enabled || connection.status !== "active") {
    return { configured: true, identitySource, error: "The managed GitHub connection is unavailable" };
  }
  if (grant.status !== "active") return { configured: true, identitySource, error: "The managed GitHub identity must be reconnected" };
  return { configured: true, identitySource, grant };
}

export async function filterResolvedGitHubConnectionsForRun<T extends {
  id: string;
  config?: unknown;
  transportConfig?: unknown;
}>(input: {
  db: Db;
  companyId: string;
  agentId: string;
  responsibleUserId?: string | null;
  connections: T[];
}): Promise<T[]> {
  const githubConnections = input.connections.filter((connection) => {
    const config = connection.config && typeof connection.config === "object"
      ? connection.config as Record<string, unknown>
      : {};
    const transportConfig = connection.transportConfig && typeof connection.transportConfig === "object"
      ? connection.transportConfig as Record<string, unknown>
      : {};
    return config.sourceTemplateKey === "github" || transportConfig.sourceTemplateKey === "github";
  });
  if (githubConnections.length === 0) return input.connections;
  const selection = await resolveManagedGitHubIdentitySelection(input.db, input.companyId, {
    agentId: input.agentId,
    responsibleUserId: input.responsibleUserId ?? null,
  });
  const selectedConnectionId = selection.grant?.connectionId ?? null;
  const githubIds = new Set(githubConnections.map((connection) => connection.id));
  return input.connections.filter((connection) =>
    !githubIds.has(connection.id) || connection.id === selectedConnectionId,
  );
}

export async function resolveManagedGitHubCredential(
  db: Db,
  secrets: GitCredentialSecretsDeps,
  companyId: string,
  context: {
    issueId?: string | null;
    heartbeatRunId?: string | null;
    responsibleUserId?: string | null;
    agentId?: string | null;
    allowStandingDelegation?: boolean;
    /** Forwarded verbatim; see `resolveManagedGitHubIdentitySelection`. Only the git provider sets it. */
    requireEnabledConnection?: boolean;
    explicitGrantId?: string;
  },
): Promise<{
  configured: boolean;
  identitySource?: "personal" | "dedicated";
  credential?: GitCredential;
  error?: string;
  /** Acquisition failed (refresh in progress, vault outage); the authorization itself may still be valid. */
  temporary?: true;
}> {
  const selection = await resolveManagedGitHubIdentitySelection(db, companyId, context);
  if (!selection.configured) return { configured: false };
  if (!selection.grant) return { configured: true, identitySource: selection.identitySource, error: selection.error };
  const acquire = async (selection: Awaited<ReturnType<typeof resolveManagedGitHubIdentitySelection>>) => {
    let grant = selection.grant!;
    if (grant.kind === "user" && grant.subjectUserId) {
      const [membership] = await db.select({ id: companyMemberships.id, role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, grant.subjectUserId),
        eq(companyMemberships.status, "active"),
      )).limit(1);
      if (!membership || membership.role === "viewer") return { configured: true, identitySource: selection.identitySource, error: "The managed GitHub identity owner is not an authorized company member" };
    }
    const expiresAt = grant.providerTenant?.oauth?.accessTokenExpiresAt;
    const refreshedAt = grant.providerTenant?.oauth?.refreshedAt;
    const expiryMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    const refreshedMs = typeof refreshedAt === "string" ? Date.parse(refreshedAt) : Number.NaN;
    if (Number.isFinite(expiryMs) && (
      expiryMs <= Date.now() + 60 * 60_000
      || !Number.isFinite(refreshedMs)
      || refreshedMs <= Date.now() - 30 * 24 * 60 * 60_000
    )) {
      grant = await toolAccessService(db).refreshOAuthGrantCredentials({
        companyId,
        connectionId: grant.connectionId,
        grantId: grant.id,
        actor: { actorType: "system", actorId: "workspace-git-credential" },
        issueId: context.issueId,
        heartbeatRunId: context.heartbeatRunId,
      });
    }
    const accessRef = grant.credentialSecretRefs.find((ref) => ref.configPath === "oauth.access_token");
    const github = grant.providerTenant?.github;
    if (!accessRef || !github) return { configured: true, identitySource: selection.identitySource, error: "The managed GitHub identity is incomplete" };
    if (github.installationCount < 1 || github.repositoryCount < 1) {
      return { configured: true, identitySource: selection.identitySource, error: "The managed GitHub identity no longer has repository access" };
    }
    const accessContext = {
      consumerType: "system" as const,
      consumerId: "workspace-git-credential",
      actorType: "system" as const,
      actorId: context.agentId ?? undefined,
      issueId: context.issueId ?? null,
      heartbeatRunId: context.heartbeatRunId ?? null,
      responsibleUserId: context.responsibleUserId ?? null,
    };
    let token: string;
    if (grant.kind === "user") {
      if (!grant.subjectUserId || !secrets.resolveUserSecretValue) {
        return { configured: true, identitySource: selection.identitySource, error: "The personal GitHub credential cannot be resolved" };
      }
      const [secret] = await db.select({
        userSecretDefinitionId: companySecrets.userSecretDefinitionId,
      }).from(companySecrets).where(and(
        eq(companySecrets.companyId, companyId),
        eq(companySecrets.id, accessRef.secretId),
        eq(companySecrets.ownerUserId, grant.subjectUserId),
      )).limit(1);
      if (!secret?.userSecretDefinitionId) return { configured: true, identitySource: selection.identitySource, error: "The personal GitHub credential is invalid" };
      const resolved = await secrets.resolveUserSecretValue(companyId, {
        definitionId: secret.userSecretDefinitionId,
        responsibleUserId: grant.subjectUserId,
        version: accessRef.versionSelector ?? "latest",
        required: true,
      }, accessContext);
      if (!resolved) return { configured: true, identitySource: selection.identitySource, error: "The personal GitHub credential is missing" };
      token = resolved.value;
    } else {
      token = await secrets.resolveSecretValue(companyId, accessRef.secretId, accessRef.versionSelector ?? "latest", { accessContext });
    }
    return {
      configured: true, identitySource: selection.identitySource,
      credential: {
        token,
        source: "managed_connection" as const,
        secretName: null,
        githubIdentity: { userId: github.userId, login: github.login },
        identitySource: grant.kind === "agent" ? "dedicated" as const : "personal" as const,
        connectionId: grant.connectionId,
        grantId: grant.id,
      },
    };
  };
  let failure: { configured: boolean; identitySource?: "personal" | "dedicated"; error?: string; temporary?: true };
  try {
    const result = await acquire(selection);
    if (result.credential) return result;
    failure = result;
  } catch {
    failure = { configured: true, identitySource: selection.identitySource, error: "GitHub credentials are temporarily unavailable", temporary: true };
  }
  if (context.explicitGrantId) return failure;
  // Retry credential acquisition, never the GitHub operation. An alternate
  // authorization must still belong to this exact principal and account.
  const alternate = await resolveManagedGitHubIdentitySelection(db, companyId, {
    ...context, excludeGrantId: selection.grant.id,
  });
  const accountId = selection.grant.providerTenant?.github?.userId;
  if (!accountId || !alternate.grant || alternate.identitySource !== selection.identitySource
    || alternate.grant.providerTenant?.github?.userId !== accountId
    || alternate.grant.subjectUserId !== selection.grant.subjectUserId
    || alternate.grant.subjectAgentId !== selection.grant.subjectAgentId) return failure;
  try { return await acquire(alternate); } catch { return failure; }
}
