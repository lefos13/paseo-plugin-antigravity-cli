import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  prepareSessionGeminiDir,
  releaseSessionGeminiDir,
  sessionGeminiDirPath,
  sweepSessionGeminiDirs,
} from "./gemini-mcp";

describe("ACP per-session --gemini-dir MCP overlay", () => {
  let root: string;
  let baseGeminiDir: string;
  const originalPaseoHome = process.env.PASEO_HOME;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "acp-gemini-mcp-"));
    baseGeminiDir = join(root, "gemini");
    mkdirSync(join(baseGeminiDir, "config"), { recursive: true });
    process.env.PASEO_HOME = join(root, "paseo-home");
  });

  afterEach(() => {
    if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalPaseoHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("mirrors base gemini entries except config/mcp_config.json and merges paseo servers", async () => {
    writeFileSync(join(baseGeminiDir, "GEMINI.md"), "# Rules\n", "utf8");
    mkdirSync(join(baseGeminiDir, "antigravity-cli"), { recursive: true });
    writeFileSync(join(baseGeminiDir, "config", "hooks.json"), '{"hooks":{}}\n', "utf8");
    writeFileSync(
      join(baseGeminiDir, "config", "mcp_config.json"),
      `\uFEFF${JSON.stringify({
        extraFlag: true,
        mcpServers: {
          "user-tools": { serverUrl: "http://127.0.0.1:18403/mcp" },
          "paseo-paseo": { serverUrl: "http://127.0.0.1:9999/stale" },
        },
      })}`,
      "utf8",
    );

    const dir = await prepareSessionGeminiDir({
      sessionId: "sess:1",
      baseGeminiDir,
      servers: {
        paseo: { type: "http", url: "http://127.0.0.1:50000/mcp", headers: { Authorization: "Bearer tok" } },
        "browser": { type: "http", url: "http://127.0.0.1:50001/mcp" },
        local: { type: "stdio", command: "node", args: ["srv.js"], env: { KEY: "VAL" } },
      },
    });

    expect(dir).toBe(sessionGeminiDirPath("sess:1"));
    expect(lstatSync(join(dir, "GEMINI.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, "GEMINI.md"))).toBe(join(baseGeminiDir, "GEMINI.md"));
    expect(lstatSync(join(dir, "antigravity-cli")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, "config")).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, "config")).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(dir, "config", "hooks.json")).isSymbolicLink()).toBe(true);

    const mergedPath = join(dir, "config", "mcp_config.json");
    expect(lstatSync(mergedPath).isSymbolicLink()).toBe(false);
    expect(statSync(mergedPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(mergedPath, "utf8"))).toEqual({
      extraFlag: true,
      mcpServers: {
        "user-tools": { serverUrl: "http://127.0.0.1:18403/mcp" },
        "paseo-paseo": {
          disabled: false,
          headers: { Authorization: "Bearer tok" },
          serverUrl: "http://127.0.0.1:50000/mcp",
        },
        "paseo-browser": {
          disabled: false,
          serverUrl: "http://127.0.0.1:50001/mcp",
        },
        "paseo-local": {
          args: ["srv.js"],
          command: "node",
          disabled: false,
          env: { KEY: "VAL" },
        },
      },
    });
  });

  it("works when base gemini config is missing and updates mirrors idempotently", async () => {
    const emptyBase = join(root, "missing-gemini");
    const dir = await prepareSessionGeminiDir({
      sessionId: "s1",
      baseGeminiDir: emptyBase,
      servers: { paseo: { type: "http", url: "http://127.0.0.1:51000/mcp" } },
    });

    expect(JSON.parse(readFileSync(join(dir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {
        "paseo-paseo": { disabled: false, serverUrl: "http://127.0.0.1:51000/mcp" },
      },
    });

    // Updating with base files added later updates mirrors cleanly without errors.
    mkdirSync(join(emptyBase, "config"), { recursive: true });
    writeFileSync(join(emptyBase, "AGENTS.md"), "# Agents\n", "utf8");
    await prepareSessionGeminiDir({
      sessionId: "s1",
      baseGeminiDir: emptyBase,
      servers: { paseo: { type: "http", url: "http://127.0.0.1:52000/mcp" } },
    });
    expect(lstatSync(join(dir, "AGENTS.md")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "config", "mcp_config.json"), "utf8")).mcpServers["paseo-paseo"]).toEqual({
      disabled: false,
      serverUrl: "http://127.0.0.1:52000/mcp",
    });
  });

  it("releases and sweeps overlays without touching base gemini files", async () => {
    const sentinel = join(baseGeminiDir, "GEMINI.md");
    writeFileSync(sentinel, "keep-me\n", "utf8");

    const deadDir = await prepareSessionGeminiDir({
      sessionId: "dead-sess",
      baseGeminiDir,
      servers: { paseo: { type: "http", url: "http://127.0.0.1:50000/mcp" } },
    });
    const liveDir = await prepareSessionGeminiDir({
      sessionId: "live/sess",
      baseGeminiDir,
      servers: { paseo: { type: "http", url: "http://127.0.0.1:50000/mcp" } },
    });

    await sweepSessionGeminiDirs(new Set(["live/sess"]));
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(liveDir)).toBe(true);

    await releaseSessionGeminiDir("live/sess");
    expect(existsSync(liveDir)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("keep-me\n");
  });
});
