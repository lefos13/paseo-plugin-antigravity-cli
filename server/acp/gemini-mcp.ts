import { lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseAgyJson } from "../agysettings";
import { PASEO_MCP_PREFIX, toAgyEntry, type AgyMcpEntry, type McpServerConfig } from "../mcp";
import { pluginDataDir, unsafePathChars } from "../plugindata";

const ACP_GEMINI_ROOT = "acp-gemini";

export interface PrepareSessionGeminiDirOptions {
  readonly sessionId: string;
  readonly baseGeminiDir: string;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
}

/** Per-session `--gemini-dir` overlay path isolated under Paseo plugin data. */
export function sessionGeminiDirPath(sessionId: string): string {
  return pluginDataDir(ACP_GEMINI_ROOT, sessionId.replace(unsafePathChars, "_"));
}

/**
 * Prepares a per-session `--gemini-dir` overlay for `agy acp` so Paseo's session MCP servers are
 * merged into `config/mcp_config.json` (loaded lazily by `agy`) instead of ACP `session/new`
 * `mcpServers` (which `agy acp` forces eager and overflows its ~10k-token customization budget).
 */
export async function prepareSessionGeminiDir(
  options: PrepareSessionGeminiDirOptions,
): Promise<string> {
  const dir = sessionGeminiDirPath(options.sessionId);
  const configDir = join(dir, "config");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(configDir, { recursive: true, mode: 0o700 });

  await mirrorSymlinks(options.baseGeminiDir, dir, "config");
  await mirrorSymlinks(join(options.baseGeminiDir, "config"), configDir, "mcp_config.json");

  const baseConfigPath = join(options.baseGeminiDir, "config", "mcp_config.json");
  const baseRoot = await readBaseMcpConfig(baseConfigPath);
  const existingServers = isPlainObject(baseRoot.mcpServers) ? baseRoot.mcpServers : {};

  const paseoEntries: Record<string, AgyMcpEntry> = {};
  for (const [key, server] of Object.entries(options.servers)) {
    paseoEntries[`${PASEO_MCP_PREFIX}${key}`] = toAgyEntry(server);
  }

  const merged = {
    ...baseRoot,
    mcpServers: {
      ...existingServers,
      ...paseoEntries,
    },
  };

  // Paseo MCP entries can hold bearer tokens and stdio env vars, so keep the merged config 0600.
  await writeFile(join(configDir, "mcp_config.json"), `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  return dir;
}

/** Removes one session's `--gemini-dir` overlay (unlinks mirrors without following them). */
export async function releaseSessionGeminiDir(sessionId: string): Promise<void> {
  await rm(sessionGeminiDirPath(sessionId), { recursive: true, force: true });
}

/** Removes stale `--gemini-dir` overlays left behind by sessions no longer open. */
export async function sweepSessionGeminiDirs(liveSessionIds: ReadonlySet<string>): Promise<void> {
  const root = pluginDataDir(ACP_GEMINI_ROOT);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  const liveNames = new Set([...liveSessionIds].map((id) => id.replace(unsafePathChars, "_")));
  for (const entry of entries) {
    if (!liveNames.has(entry.name)) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

async function mirrorSymlinks(sourceDir: string, targetDir: string, skipName: string): Promise<void> {
  let sourceNames: Set<string>;
  try {
    const entries = await readdir(sourceDir, { withFileTypes: true });
    sourceNames = new Set(entries.map((entry) => entry.name).filter((name) => name !== skipName));
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
      sourceNames = new Set();
    } else {
      throw error;
    }
  }

  const existing = await readdir(targetDir, { withFileTypes: true });
  for (const entry of existing) {
    if (entry.name !== skipName && !sourceNames.has(entry.name)) {
      await rm(join(targetDir, entry.name), { recursive: true, force: true });
    }
  }

  for (const name of sourceNames) {
    const target = join(sourceDir, name);
    const linkPath = join(targetDir, name);
    if (await isSymlinkTo(linkPath, target)) continue;
    await rm(linkPath, { recursive: true, force: true });
    await symlink(target, linkPath);
  }
}

async function isSymlinkTo(linkPath: string, expectedTarget: string): Promise<boolean> {
  try {
    const info = await lstat(linkPath);
    if (!info.isSymbolicLink()) return false;
    return (await readlink(linkPath)) === expectedTarget;
  } catch {
    return false;
  }
}

async function readBaseMcpConfig(path: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return {};
    throw error;
  }
  const parsed = parseAgyJson(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${path} must be a JSON object`);
  }
  return parsed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}
