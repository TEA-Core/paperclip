import { redactSecretTokens } from "../log-redaction.js";

// Redaction for HTTP log payloads.
//
// `customProps` in logger.ts copies `req.body` / `req.params` / `req.query`
// verbatim into the 4xx/5xx log lines so operators can diagnose. That means
// Better Auth's `POST /api/auth/sign-in/email` body (which has the user's
// plaintext password) and similar payloads (sign-up, reset-password, API
// keys via Authorization header equivalents) end up on disk.
//
// This walker returns a shallow copy of the input with values for sensitive
// keys replaced with the literal string "[REDACTED]". Recurses into nested
// objects/arrays. Caps depth so a hostile or accidental cycle can't pin
// the logger.

const SENSITIVE_KEYS = new Set<string>([
  // Provider setup payloads deliberately group all durable authentication
  // material under `credentials`. Redact the whole subtree instead of trying
  // to keep an ever-changing allowlist of provider-specific field names in
  // sync with every connector.
  "sealed",
  "handoff",
  "claim",
  "claimid",
  "claim_id",
  "managertoken",
  "manager_token",
  "configurationtoken",
  "configuration_token",
  "credential",
  "credentials",
  // The app-connect/reconnect envelope. Its keys are caller-chosen provider
  // config paths (`credentials.authorization`, `headers.X-Api-Key`), so they
  // never match a leaf name in this set; redact the envelope by name. This is
  // the durable half: the path list in http-log-redaction.ts only ever covers
  // shapes someone has already seen leak.
  "credentialvalues",
  "password",
  "currentpassword",
  "newpassword",
  "passwordconfirmation",
  "password_confirmation",
  "passwordconfirm",
  "password_confirm",
  "confirmpassword",
  "confirm_password",
  // Secret creation/update bodies use a generic `value` field. Failure logs
  // must prefer losing that diagnostic value over persisting credential
  // material. `token` is likewise ambiguous but frequently credential-bearing.
  "value",
  "token",
  "secret",
  "client_secret",
  "clientsecret",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "api_key",
  "apikey",
  // Probe keys are transient, including rejected or future provider names.
  // Redact the whole container instead of maintaining a second key allowlist.
  "testcredentials",
  "authorization",
  "auth_token",
  "authtoken",
  "session_token",
  "sessiontoken",
  "private_key",
  "privatekey",
  // Defense in depth for legacy, malformed, or provider-specific payloads
  // that place a credential outside the standard `credentials` envelope.
  "app_secret",
  "appsecret",
  "application_secret",
  "applicationsecret",
  "bot_token",
  "bottoken",
  "secret_token",
  "secrettoken",
  "signing_secret",
  "signingsecret",
  "webhook_secret",
  "webhooksecret",
  "webhookkey",
  "webhookurl",
  "paperclip_capability",
  // The Claude setup-token login fields. `browserCode` carries the one-time
  // sign-in code and `authorization_code` carries the OAuth code; neither may
  // reach a log line.
  "browsercode",
  "authorization_code",
  "code_verifier",
  "codeverifier",
  "authorizationcode",
  // The workspace login handoff ticket (PAP-17572). It is a signed bearer
  // credential carried as a query parameter, so it must never reach a log line
  // even though the exchange itself answers 302.
  "ticket",
  // Not secrets Paperclip holds, but attacker-authored prose: an OAuth provider
  // controls `error_description` / `error_uri` on the callback query string, and
  // `customProps` copies the whole query into 4xx log lines. Paperclip maps the
  // `error` code to its own copy instead of reflecting these, so they have no
  // debugging value here either (PAP-17108).
  "error_description",
  "errordescription",
  "error_uri",
  "erroruri",
]);

const MAX_DEPTH = 6;
const REDACTED = "[REDACTED]";
const URLISH_KEYS = new Set<string>([
  "href",
  "locator",
  "source",
  "source_locator",
  "sourcelocator",
  "source_url",
  "sourceurl",
  "uri",
  "url",
  // The Claude setup-token login URL. A structured `loginUrl` that reaches a log
  // sink keeps its origin and path only; the OAuth query, fragment, and any
  // credentials are stripped (SR-5 backstop).
  "loginurl",
  "login_url",
]);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase());
}

function isUrlishKey(key: string): boolean {
  return URLISH_KEYS.has(key.toLowerCase());
}

export function stripSecretBearingUrlParts(value: string): string {
  const suffixStart = value.search(/[?#]/);
  const withoutQueryOrFragment =
    (suffixStart === -1 ? value : value.slice(0, suffixStart)).replace(
      /(^|^[a-z][a-z\d+.-]*:\/\/[^/]*)(\/(?:(?:api\/)?invites\/(?![^/]+\/revoke(?:\/|$))|invite\/))[^/]+/i,
      "$1$2[REDACTED]",
    );

  try {
    const url = new URL(withoutQueryOrFragment);
    if (!url.username && !url.password) return withoutQueryOrFragment;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    // Request URLs are normally origin-form paths rather than absolute URLs.
    // They still need the same query/fragment policy as URL-valued payloads.
    return withoutQueryOrFragment;
  }
}

function redactWalk(
  value: unknown,
  depth: number,
  scrubTokens: boolean,
): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (scrubTokens && typeof value === "string") return redactSecretTokens(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (depth + 1 > MAX_DEPTH) return undefined;
    return value.map((entry) => redactWalk(entry, depth + 1, scrubTokens));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    if (typeof entry === "string" && isUrlishKey(key)) {
      const stripped = stripSecretBearingUrlParts(entry);
      out[key] = scrubTokens ? redactSecretTokens(stripped) : stripped;
      continue;
    }
    out[key] = redactWalk(entry, depth + 1, scrubTokens);
  }
  return out;
}

export function redactSensitive(value: unknown, depth = 0): unknown {
  return redactWalk(value, depth, false);
}

/**
 * Log-only redaction for HTTP log lines: {@link redactSensitive} plus masking
 * of credential-shaped tokens in every string leaf. Response sanitisation keeps
 * using {@link redactSensitive}.
 */
export function redactHttpLogPayload(value: unknown): unknown {
  return redactWalk(value, 0, true);
}

const MAX_ERROR_LOG_DEPTH = 50;
const MAX_ERROR_LOG_NODES = 2048;
const MAX_ERROR_LOG_CHARACTERS = 64 * 1024;
const ERROR_LOG_CORE_KEYS = new Set(["type", "name", "message", "stack"]);
const ERROR_LOG_TRUNCATED = "...[truncated]";

function redactErrorCoreString(value: string): string {
  const redacted = redactSecretTokens(value);
  return redacted.length > MAX_ERROR_LOG_CHARACTERS
    ? `${redacted.slice(0, MAX_ERROR_LOG_CHARACTERS)}${ERROR_LOG_TRUNCATED}`
    : redacted;
}

/**
 * Mask error string values without mutating their source. The error's own type,
 * name, message and stack are capped individually; other fields share budgets
 * and only the over-budget field or subtree is replaced. The whole error is
 * replaced only when copying it throws. Logging from a response's finish
 * listener must never throw.
 */
export function redactErrorLogStrings(value: unknown): unknown {
  const ancestors = new Set<object>();
  let remainingNodes = MAX_ERROR_LOG_NODES;
  let remainingCharacters = MAX_ERROR_LOG_CHARACTERS;

  function visit(entry: unknown, depth: number, isError: boolean): unknown {
    if (isError && typeof entry === "string") return redactErrorCoreString(entry);
    if (depth > MAX_ERROR_LOG_DEPTH || --remainingNodes < 0) return REDACTED;
    if (typeof entry === "string") {
      if (entry.length > remainingCharacters) return REDACTED;
      remainingCharacters -= entry.length;
      return redactSecretTokens(entry);
    }
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) return entry;
    if (ancestors.has(entry)) return "[Circular]";
    ancestors.add(entry);

    const { toJSON } = entry as { toJSON?: unknown };
    let redacted: unknown;
    if (typeof toJSON === "function") {
      redacted = visit(Reflect.apply(toJSON, entry, []), depth + 1, isError);
    } else if (typeof entry === "function") {
      redacted = undefined;
    } else if (Array.isArray(entry)) {
      const length = entry.length;
      if (length > remainingNodes) {
        redacted = REDACTED;
      } else {
        const items: unknown[] = [];
        for (let index = 0; index < length; index++) {
          items.push(visit(entry[index], depth + 1, false));
        }
        redacted = items;
      }
    } else {
      const keys = Object.keys(entry);
      const keyCharacters = isError ? 0 : keys.reduce((total, key) => total + key.length, 0);
      if (!isError && (keys.length > remainingNodes || keyCharacters > remainingCharacters)) {
        redacted = REDACTED;
      } else {
        remainingCharacters -= keyCharacters;
        const fields: Record<string, unknown> = Object.create(null);
        for (const key of keys) {
          const field = (entry as Record<string, unknown>)[key];
          fields[key] =
            isError && ERROR_LOG_CORE_KEYS.has(key) && typeof field === "string"
              ? redactErrorCoreString(field)
              : visit(field, depth + 1, false);
        }
        redacted = fields;
      }
    }
    ancestors.delete(entry);
    return redacted;
  }

  try {
    // This boundary encloses every property access, proxy enumeration and
    // toJSON call. Never return the original value or exception on failure.
    return visit(value, 0, true);
  } catch {
    return REDACTED;
  }
}

function collectSensitiveStringValuesInto(
  value: unknown,
  values: Set<string>,
  collectAll: boolean,
  depth: number,
): void {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (collectAll && value.length > 0) values.add(value);
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectSensitiveStringValuesInto(entry, values, collectAll, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    collectSensitiveStringValuesInto(
      entry,
      values,
      collectAll || isSensitiveKey(key),
      depth + 1,
    );
  }
}

/** Collects submitted credential strings without exposing them to callers' logs. */
export function collectSensitiveStringValues(value: unknown): string[] {
  const values = new Set<string>();
  collectSensitiveStringValuesInto(value, values, false, 0);
  return [...values];
}

function encodedSensitiveVariants(values: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const value of values) {
    const normalizedValues = new Set([value, value.trim()]);
    for (const normalizedValue of normalizedValues) {
      if (normalizedValue.length === 0) continue;
      variants.add(normalizedValue);
      const json = JSON.stringify(normalizedValue);
      if (json.length >= 2) variants.add(json.slice(1, -1));
      try {
        const urlEncoded = encodeURIComponent(normalizedValue);
        variants.add(urlEncoded);
        variants.add(urlEncoded.replaceAll("%20", "+"));
      } catch {
        // A lone UTF-16 surrogate is not URI-encodable. The raw and JSON-escaped
        // forms are still covered, and error handling must never throw again
        // while trying to sanitize malformed input.
      }
    }
  }
  return [...variants]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
}

/**
 * Redacts sensitive-shaped fields, then removes submitted credential values
 * wherever an upstream validator/provider echoed them into otherwise-safe
 * response prose.
 */
export function redactSensitiveValueOccurrences(
  value: unknown,
  sensitiveValues: readonly string[],
): unknown {
  const variants = encodedSensitiveVariants(sensitiveValues);
  const redacted = redactSensitive(value);

  const visit = (entry: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return undefined;
    if (typeof entry === "string") {
      return variants.reduce(
        (text, sensitiveValue) => text.replaceAll(sensitiveValue, REDACTED),
        entry,
      );
    }
    if (entry === null || typeof entry !== "object") return entry;
    if (Array.isArray(entry))
      return entry.map((item) => visit(item, depth + 1));
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>).map(([key, item]) => [
        key,
        visit(item, depth + 1),
      ]),
    );
  };

  return visit(redacted, 0);
}
