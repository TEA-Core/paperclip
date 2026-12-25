import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import path, { resolve } from "node:path";
import { resolveDefaultSecretsKeyFilePath } from "../home-paths.js";
import { resolvePaperclipHomeDir } from "@paperclipai/shared/home-paths";
import { SecretProviderClientError } from "./types.js";
import type {
  PreparedSecretVersion,
  SecretProviderHealthCheck,
  SecretProviderModule,
  SecretProviderValidationResult,
  StoredSecretVersionMaterial,
} from "./types.js";
import { badRequest } from "../errors.js";
import { logger } from "../middleware/logger.js";

function isPathInside(candidatePath: string, rootPath: string): boolean {
  const candidate = resolve(candidatePath);
  const root = resolve(rootPath);
  return candidate === root || candidate.startsWith(`${root}/`);
}

function enforceKeyPathIsolation(keyPath: string): void {
  const paperclipHome = resolvePaperclipHomeDir();
  if (isPathInside(keyPath, paperclipHome)) {
    throw new Error(
      `Security violation: secrets master key file is reachable from agent execution workspaces. ` +
        `Key path ${keyPath} is inside the Paperclip home volume. ` +
        `Move the key file outside the agent-visible volume (e.g. /etc/paperclip/secrets/master.key) ` +
        `or set PAPERCLIP_SECRETS_MASTER_KEY_FILE to an isolated path.`,
    );
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Bounded-depth traversal of PAPERCLIP_HOME for stray master.key files. The
// sweep must descend into dot-directories (the SUP-12233 orphan lived under
// /paperclip/.paperclip/...) — a dot-blind glob reproduces the original miss.
const ORPHAN_KEY_SWEEP_MAX_DEPTH = 8;
const ORPHAN_KEY_SWEEP_EXCLUDED_DIRS = new Set(["node_modules", ".git", "worktrees", "workspaces"]);

function findMasterKeyFilesUnderHome(rootDir: string, configuredKeyPath: string): string[] {
  const hits: string[] = [];
  const stack: Array<[dir: string, depth: number]> = [[rootDir, 0]];
  while (stack.length > 0) {
    const [dir, depth] = stack.pop()!;
    if (depth >= ORPHAN_KEY_SWEEP_MAX_DEPTH) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ORPHAN_KEY_SWEEP_EXCLUDED_DIRS.has(entry.name)) continue;
        stack.push([fullPath, depth + 1]);
      } else if (entry.name === "master.key") {
        if (resolve(fullPath) === resolve(configuredKeyPath)) continue;
        hits.push(fullPath);
      }
    }
  }
  return hits;
}

export function assertKeyPathAtBoot(): void {
  const keyPath = resolveMasterKeyFilePath();
  const paperclipHome = resolvePaperclipHomeDir();
  const insideHome = isPathInside(keyPath, paperclipHome);
  const envKeyRaw = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
  const hasEnvKey = envKeyRaw && envKeyRaw.trim().length > 0;
  const envKeyFingerprint = hasEnvKey ? sha256Hex(envKeyRaw.trim()).slice(0, 12) : null;

  let fileKeyFingerprint: string | null = null;
  if (existsSync(keyPath)) {
    try {
      const raw = readFileSync(keyPath, "utf8");
      const decoded = decodeMasterKey(raw);
      if (decoded) {
        fileKeyFingerprint = sha256Hex(decoded.toString("hex")).slice(0, 12);
      }
    } catch {
      // best effort; health check surfaces persistent read problems.
    }
  }

  logger.info(
    {
      keyPath,
      keySource: hasEnvKey ? "env" : "file",
      insidePaperclipHome: insideHome,
      paperclipHome,
      envKeyFingerprint,
      fileKeyFingerprint,
    },
    "secrets master key path resolved at boot",
  );

  const orphanedKeyPaths = findMasterKeyFilesUnderHome(paperclipHome, keyPath);
  const readableOrphans: Array<{ path: string; fingerprint: string }> = [];
  for (const orphanPath of orphanedKeyPaths) {
    let raw: string;
    try {
      raw = readFileSync(orphanPath, "utf8");
    } catch {
      logger.warn(
        { keyPath: orphanPath },
        "master.key found under PAPERCLIP_HOME at boot but is not readable by this uid; " +
          "not failing closed on it, but the operator should remove it or root-own its directory",
      );
      continue;
    }
    const decoded = decodeMasterKey(raw);
    const fingerprint = decoded ? sha256Hex(decoded.toString("hex")).slice(0, 12) : sha256Hex(raw).slice(0, 12);
    readableOrphans.push({ path: orphanPath, fingerprint });
    logger.warn(
      { keyPath: orphanPath, fileKeyFingerprint: fingerprint },
      "readable orphaned master.key found under PAPERCLIP_HOME at boot; failing closed",
    );
  }

  if (readableOrphans.length > 0) {
    const hits = readableOrphans
      .map(({ path: orphanPath, fingerprint }) => `${orphanPath} (sha256:${fingerprint})`)
      .join(", ");
    throw new Error(
      `Security violation: readable master.key file(s) found under PAPERCLIP_HOME outside the configured key path; ` +
        `the agent uid can read: ${hits}. ` +
        `Remove the orphaned key file(s) or make them unreadable to the agent uid (e.g. root-own the containing directory) before starting.`,
    );
  }

  if (insideHome && hasEnvKey) {
    logger.warn(
      {
        keyPath,
        paperclipHome,
      },
      "secrets master key file resolves inside PAPERCLIP_HOME while PAPERCLIP_SECRETS_MASTER_KEY is set; " +
        "the isolated key path is not configured. Set PAPERCLIP_SECRETS_MASTER_KEY_FILE to an isolated path outside " +
        "PAPERCLIP_HOME (e.g. /etc/paperclip/secrets/master.key).",
    );
  }
}

interface LocalEncryptedMaterial extends StoredSecretVersionMaterial {
  scheme: "local_encrypted_v1";
  iv: string;
  tag: string;
  ciphertext: string;
}

export type LocalEncryptedKeyEnv = Partial<Record<
  "PAPERCLIP_SECRETS_MASTER_KEY" | "PAPERCLIP_SECRETS_MASTER_KEY_FILE", string | undefined
>>;

function resolveMasterKeyFilePath(env: LocalEncryptedKeyEnv = process.env) {
  const fromEnv = env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
  return resolveDefaultSecretsKeyFilePath();
}

function decodeMasterKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^[A-Fa-f0-9]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // ignored
  }

  if (Buffer.byteLength(trimmed, "utf8") === 32) {
    return Buffer.from(trimmed, "utf8");
  }
  return null;
}

/** Check the configured key without reading, creating, or changing key files. */
export function isValidLocalEncryptedMasterKey(raw: string): boolean {
  return decodeMasterKey(raw) !== null;
}

function loadOrCreateMasterKey(allowCreate = true, env: LocalEncryptedKeyEnv = process.env, options:{readOnly?:boolean}={}): Buffer {
  const envKeyRaw = env.PAPERCLIP_SECRETS_MASTER_KEY;
  const keyPath = resolveMasterKeyFilePath(env);
  enforceKeyPathIsolation(keyPath);
  if (envKeyRaw && envKeyRaw.trim().length > 0) {
    const fromEnv = decodeMasterKey(envKeyRaw);
    if (!fromEnv) {
      throw badRequest(
        "Invalid PAPERCLIP_SECRETS_MASTER_KEY (expected 32-byte base64, 64-char hex, or raw 32-char string)",
      );
    }

    if (existsSync(keyPath)) {
      enforceKeyFilePermissionsBestEffort(keyPath);
      try {
        const fileRaw = readFileSync(keyPath, "utf8");
        const fromFile = decodeMasterKey(fileRaw);
        if (fromFile && !fromFile.equals(fromEnv)) {
          const envFingerprint = sha256Hex(envKeyRaw.trim()).slice(0, 12);
          const fileFingerprint = sha256Hex(fromFile.toString("hex")).slice(0, 12);
          throw badRequest(
            `Refusing to start: the master key file at ${keyPath} disagrees with PAPERCLIP_SECRETS_MASTER_KEY. ` +
              `The env key fingerprint (sha256:${envFingerprint}) does not match the file key fingerprint (sha256:${fileFingerprint}). ` +
              `Remove the stray key file, or set PAPERCLIP_SECRETS_MASTER_KEY to the key that matches the file. ` +
              `Loading the wrong key would silently corrupt all existing encrypted secrets.`,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Refusing to start")) {
          throw err;
        }
        throw badRequest(`Could not read secrets master key file at ${keyPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return fromEnv;
  }


  if (existsSync(keyPath)) {
    if(options.readOnly){
      if((statSync(keyPath).mode&0o077)!==0)throw new Error("Secrets master key permissions are unsafe for inspection");
    }else enforceKeyFilePermissionsBestEffort(keyPath);
    const raw = readFileSync(keyPath, "utf8");
    const decoded = decodeMasterKey(raw);
    if (!decoded) {
      throw badRequest(`Invalid secrets master key at ${keyPath}`);
    }
    return decoded;
  }

  if (options.readOnly) throw new Error(`Secrets master key file is missing: ${keyPath}`);
  if (!allowCreate) throw new Error(`Secrets master key file is missing: ${keyPath}`);
  if (process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION !== "1") {
    throw badRequest(
      `No secrets master key found at ${keyPath} and PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION is not set to "1". ` +
        `Refusing to auto-generate a master key to prevent silent data loss. ` +
        `Set PAPERCLIP_SECRETS_MASTER_KEY or PAPERCLIP_SECRETS_MASTER_KEY_FILE to the existing key, ` +
        `or set PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION=1 to allow one-time key generation.`,
    );
  }
  const dir = path.dirname(keyPath);
  mkdirSync(dir, { recursive: true });
  const generated = randomBytes(32);
  const temporaryPath = `${keyPath}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  writeFileSync(temporaryPath, generated.toString("base64"), { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    // A hard link publishes a complete file without overwriting a competitor's
    // key. Opening the destination with wx would expose an empty/partial file.
    try {
      linkSync(temporaryPath, keyPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  } finally {
    unlinkSync(temporaryPath);
  }
  return loadOrCreateMasterKey(false, env);
}

/** Derive a purpose-specific instance secret without exposing or reusing the vault key. */
export function deriveLocalEncryptedInstanceSecret(purpose: string, env: LocalEncryptedKeyEnv = process.env, options: { allowCreate?: boolean;readOnly?:boolean } = {}): string {
  return Buffer.from(hkdfSync("sha256", loadOrCreateMasterKey(options.readOnly?false:options.allowCreate ?? true, env,{readOnly:options.readOnly}), Buffer.alloc(0),
    `paperclip:instance-secret:v1\0${purpose}`, 32)).toString("base64url");
}

function enforceKeyFilePermissionsBestEffort(keyPath: string) {
  try {
    const mode = statSync(keyPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      chmodSync(keyPath, 0o600);
    }
  } catch {
    // best effort only; health checks surface persistent permission problems.
  }
}

function prepareManagedVersion(value: string): PreparedSecretVersion {
  const masterKey = loadOrCreateMasterKey();
  const valueSha256 = sha256Hex(value);
  return {
    material: encryptValue(masterKey, value),
    valueSha256,
    fingerprintSha256: valueSha256,
    externalRef: null,
  };
}

async function inspectLocalEncryptedHealth(): Promise<SecretProviderHealthCheck> {
  const envKeyRaw = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
  if (envKeyRaw && envKeyRaw.trim().length > 0) {
    if (!decodeMasterKey(envKeyRaw)) {
      return {
        provider: "local_encrypted",
        status: "error",
        message:
          "PAPERCLIP_SECRETS_MASTER_KEY is invalid; expected 32-byte base64, 64-char hex, or raw 32-char string",
      };
    }

    const keyPath = resolveMasterKeyFilePath();
    try {
      enforceKeyPathIsolation(keyPath);
    } catch (err) {
      return {
        provider: "local_encrypted",
        status: "error",
        message: err instanceof Error ? err.message : String(err),
        details: { keySource: "env", keyFilePath: keyPath },
      };
    }
    if (existsSync(keyPath)) {
      try {
        const fileRaw = readFileSync(keyPath, "utf8");
        const fromFile = decodeMasterKey(fileRaw);
        const fromEnv = decodeMasterKey(envKeyRaw);
        if (fromFile && fromEnv && !fromFile.equals(fromEnv)) {
          const envFingerprint = sha256Hex(envKeyRaw.trim()).slice(0, 12);
          const fileFingerprint = sha256Hex(fromFile.toString("hex")).slice(0, 12);
          return {
            provider: "local_encrypted",
            status: "error",
            message:
              `Master key file at ${keyPath} disagrees with PAPERCLIP_SECRETS_MASTER_KEY ` +
              `(env sha256:${envFingerprint} vs file sha256:${fileFingerprint}). ` +
              `Remove the stray key file or align PAPERCLIP_SECRETS_MASTER_KEY with the file.`,
            details: { keySource: "env", keyFilePath: keyPath, envKeyFingerprint: envFingerprint, fileKeyFingerprint: fileFingerprint },
          };
        }
      } catch (err) {
        return {
          provider: "local_encrypted",
          status: "error",
          message: `Could not read secrets master key file at ${keyPath}: ${err instanceof Error ? err.message : String(err)}`,
          details: { keySource: "env", keyFilePath: keyPath },
        };
      }
    }

    return {
      provider: "local_encrypted",
      status: "ok",
      message: "Local encrypted provider is using PAPERCLIP_SECRETS_MASTER_KEY",
      backupGuidance: [
        "Back up the configured master key separately from the database.",
        "A restore needs both the database metadata and the same master key.",
      ],
      details: { keySource: "env", keyFilePath: existsSync(keyPath) ? keyPath : null },
    };
  }

  const keyPath = resolveMasterKeyFilePath();
  try {
    enforceKeyPathIsolation(keyPath);
  } catch (err) {
    return {
      provider: "local_encrypted",
      status: "error",
      message: err instanceof Error ? err.message : String(err),
      details: { keySource: "file", keyFilePath: keyPath },
    };
  }
  if (!existsSync(keyPath)) {
    const allowKeyGeneration = process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION === "1";
    return {
      provider: "local_encrypted",
      status: "warn",
      message: `Secrets key file does not exist yet: ${keyPath}`,
      warnings: allowKeyGeneration
        ? ["PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION is enabled; the first managed secret write will create this key file with 0600 permissions."]
        : ["The key file does not exist and PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION is not set to \"1\"; managed secret writes will fail until a key is provided."],
      backupGuidance: [
        "Back up the key file together with database backups.",
        "The database alone cannot restore local encrypted secret values.",
      ],
      details: { keySource: "file", keyFilePath: keyPath, allowKeyGeneration },
    };
  }

  let mode: number | null = null;
  try {
    mode = statSync(keyPath).mode & 0o777;
  } catch (err) {
    return {
      provider: "local_encrypted",
      status: "error",
      message: `Could not stat secrets key file: ${err instanceof Error ? err.message : String(err)}`,
      details: { keySource: "file", keyFilePath: keyPath },
    };
  }

  try {
    const raw = readFileSync(keyPath, "utf8");
    if (!decodeMasterKey(raw)) {
      return {
        provider: "local_encrypted",
        status: "error",
        message: `Invalid key material in ${keyPath}`,
        details: { keySource: "file", keyFilePath: keyPath },
      };
    }
  } catch (err) {
    return {
      provider: "local_encrypted",
      status: "error",
      message: `Could not read secrets key file: ${err instanceof Error ? err.message : String(err)}`,
      details: { keySource: "file", keyFilePath: keyPath },
    };
  }

  // Windows has no POSIX permission bits: stat() reports 0o666 for any writable
  // file and chmod cannot restrict it, so this check would always warn there.
  const warnings =
    process.platform !== "win32" && mode !== null && (mode & 0o077) !== 0
      ? [`Secrets key file permissions are ${mode.toString(8)}; run chmod 600 ${keyPath}`]
      : [];
  return {
    provider: "local_encrypted",
    status: warnings.length > 0 ? "warn" : "ok",
    message: `Local encrypted provider configured with key file ${keyPath}`,
    warnings,
    backupGuidance: [
      "Back up the key file together with database backups.",
      "The database alone cannot restore local encrypted secret values.",
    ],
    details: { keySource: "file", keyFilePath: keyPath },
  };
}

function encryptBytesValue(masterKey: Buffer, plain: Buffer): LocalEncryptedMaterial {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  const encrypted = cipher.update(plain);
  const final = cipher.final();
  const ciphertext = final.length === 0 ? encrypted : Buffer.concat([encrypted, final]);
  const tag = cipher.getAuthTag();
  return {
    scheme: "local_encrypted_v1",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function encryptValue(masterKey: Buffer, value: string): LocalEncryptedMaterial {
  return encryptBytesValue(masterKey, Buffer.from(value, "utf8"));
}

function decryptBytesValue(masterKey: Buffer, material: LocalEncryptedMaterial): Buffer {
  const iv = Buffer.from(material.iv, "base64");
  const tag = Buffer.from(material.tag, "base64");
  const ciphertext = Buffer.from(material.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAuthTag(tag);
  try {
    const decrypted = decipher.update(ciphertext);
    const final = decipher.final();
    return final.length === 0 ? decrypted : Buffer.concat([decrypted, final]);
  } catch (err) {
    const keyFingerprint = createHash("sha256").update(masterKey).digest("hex").slice(0, 12);
    throw new Error(
      `Secret decryption failed (master key fingerprint: ${keyFingerprint}). ` +
        `This usually means the master key does not match the key used to encrypt the secret. ` +
        `Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function decryptValue(masterKey: Buffer, material: LocalEncryptedMaterial): string {
  return decryptBytesValue(masterKey, material).toString("utf8");
}

function asLocalEncryptedMaterial(value: StoredSecretVersionMaterial): LocalEncryptedMaterial {
  if (
    value &&
    typeof value === "object" &&
    value.scheme === "local_encrypted_v1" &&
    typeof value.iv === "string" &&
    typeof value.tag === "string" &&
    typeof value.ciphertext === "string"
  ) {
    return value as LocalEncryptedMaterial;
  }
  throw badRequest("Invalid local_encrypted secret material");
}

function resolveLocalEncryptedValue<T>(operation: () => T): T {
  try {
    return operation();
  } catch (cause) {
    // This boundary contains only local key I/O and decryption, never database work.
    throw new SecretProviderClientError({
      code: "provider_unavailable", provider: "local_encrypted", operation: "resolveVersion",
      message: cause instanceof Error ? cause.message : "Local encrypted secret could not be resolved",
      cause,
    });
  }
}

const LOCAL_ENCRYPTED_MASTER_KEY = Symbol("local_encrypted_master_key");

/** Reuse one resolved key within a single batch; reload it for the next operation. */
export function createLocalEncryptedCipher(mode: "read" | "write",options:{readOnly?:boolean}={}) {
  if(mode==="write"&&options.readOnly)throw badRequest("Read-only inspection cannot create an encryption writer");
  const masterKey = mode === "write"
    ? loadOrCreateMasterKey()
    : resolveLocalEncryptedValue(() => loadOrCreateMasterKey(false,process.env,options));
  return {
    [LOCAL_ENCRYPTED_MASTER_KEY]: masterKey,
    encrypt(value: string): StoredSecretVersionMaterial {
      return encryptValue(masterKey, value);
    },
    encryptBytes(plain: Buffer): StoredSecretVersionMaterial {
      return encryptBytesValue(masterKey, plain);
    },
    decrypt(material: StoredSecretVersionMaterial): string {
      return resolveLocalEncryptedValue(() => decryptValue(masterKey, asLocalEncryptedMaterial(material)));
    },
    decryptBytes(material: StoredSecretVersionMaterial): Buffer {
      return resolveLocalEncryptedValue(() => decryptBytesValue(masterKey, asLocalEncryptedMaterial(material)));
    },
  };
}

/**
 * Return an independent copy of the resolved master key for off-thread worker
 * pools that transfer and zeroize their own buffer. Returns `null` for test
 * doubles that do not originate from `createLocalEncryptedCipher`.
 */
export function copyLocalEncryptedCipherKey(
  cipher: ReturnType<typeof createLocalEncryptedCipher>,
): Uint8Array | null {
  const key = (cipher as { [LOCAL_ENCRYPTED_MASTER_KEY]?: Buffer })[LOCAL_ENCRYPTED_MASTER_KEY];
  return key ? new Uint8Array(key) : null;
}

export const localEncryptedProvider: SecretProviderModule = {
  id: "local_encrypted",
  descriptor() {
    return {
      id: "local_encrypted",
      label: "Local encrypted (default)",
      requiresExternalRef: false,
      supportsManagedValues: true,
      supportsExternalReferences: false,
      configured: true,
    };
  },
  async validateConfig(input): Promise<SecretProviderValidationResult> {
    const warnings: string[] = [];
    if (input?.deploymentMode === "authenticated" && input.strictMode !== true) {
      warnings.push("Strict secret mode should be enabled for authenticated deployments");
    }
    const health = await inspectLocalEncryptedHealth();
    if (health.status === "error") {
      throw badRequest(health.message);
    }
    warnings.push(...(health.warnings ?? []));
    return { ok: true, warnings };
  },
  async createSecret(input) {
    return prepareManagedVersion(input.value);
  },
  async createVersion(input) {
    return prepareManagedVersion(input.value);
  },
  async linkExternalSecret() {
    throw badRequest("local_encrypted does not support external reference secrets");
  },
  async resolveVersion(input) {
    return createLocalEncryptedCipher("read").decrypt(input.material);
  },
  async deleteOrArchive() {
    // Secret metadata deletion is handled in Paperclip DB; the local key is shared and must remain.
  },
  async healthCheck() {
    return inspectLocalEncryptedHealth();
  },
};
