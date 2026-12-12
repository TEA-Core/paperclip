import path from "node:path";
import {
  expandHomePrefix,
  resolveDefaultConfigPath,
  resolveDefaultContextPath,
  resolvePaperclipInstanceId,
} from "./home.js";
import { noteOperatorFlag } from "@paperclipai/shared/boot-env";
export interface DataDirOptionLike {
  dataDir?: string;
  config?: string;
  context?: string | boolean;
  instance?: string;
}

export interface DataDirCommandSupport {
  hasConfigOption?: boolean;
  hasContextOption?: boolean;
}

export function applyDataDirOverride(
  options: DataDirOptionLike,
  support: DataDirCommandSupport = {},
): string | null {
  const rawDataDir = options.dataDir?.trim();
  if (!rawDataDir) return null;

  const resolvedDataDir = path.resolve(expandHomePrefix(rawDataDir));
  noteOperatorFlag("PAPERCLIP_HOME", resolvedDataDir);

  if (support.hasConfigOption) {
    const hasConfigOverride = Boolean(options.config?.trim()) || Boolean(process.env.PAPERCLIP_CONFIG?.trim());
    if (!hasConfigOverride) {
      const instanceId = resolvePaperclipInstanceId(options.instance);
      noteOperatorFlag("PAPERCLIP_INSTANCE_ID", instanceId);
      noteOperatorFlag("PAPERCLIP_CONFIG", resolveDefaultConfigPath(instanceId));
    }
  }

  if (support.hasContextOption) {
    const contextStr = typeof options.context === "string" ? options.context.trim() : "";
    const hasContextOverride = Boolean(contextStr) || Boolean(process.env.PAPERCLIP_CONTEXT?.trim());
    if (!hasContextOverride) {
      noteOperatorFlag("PAPERCLIP_CONTEXT", resolveDefaultContextPath());
    }
  }

  return resolvedDataDir;
}
