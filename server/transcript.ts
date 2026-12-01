import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { pluginDataDir, unsafePathChars } from "./plugindata";
import { decodeArgs } from "./subagents";
import { mapToolDetail } from "./tools";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Remembers the timeline rows a conversation produced so `session.open` with `history: "replay"`
 * can publish them again after a daemon restart or an agent import.
 *
 * Items are keyed by id because streaming updates republish the same row with more text; keeping
 * only the newest snapshot per id is what makes replay match the live view.
 */
const MAX_ITEMS = 5000;
const WRITE_DEBOUNCE_MS = 250;

export interface NativeTranscriptOptions {
  geminiRoot?: string;
  cwd?: string;
}

export class TranscriptStore {
  private readonly items = new Map<string, ProviderTimelineItem>();
  /**
   * Resolved once, not per write: a debounced write can outlive the test or session that created
   * it, and reading `PASEO_HOME` at write time would then file its rows under a different home.
   */
  private readonly path: string;
  private writeTimer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(conversationId: string) {
    this.path = transcriptPath(conversationId);
  }

  static async load(
    conversationId: string,
    options?: NativeTranscriptOptions,
  ): Promise<TranscriptStore> {
    const store = new TranscriptStore(conversationId);
    try {
      const raw = await readFile(store.path, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
          const item = JSON.parse(trimmed) as ProviderTimelineItem;
          if (item && typeof item === "object" && typeof item.id === "string") {
            if (item.type === "assistant_message" && typeof item.text === "string") {
              item.text = cleanMarkdownMath(item.text);
            }
            store.items.set(item.id, item);
          }
        } catch {
          // A torn final line is expected after a hard kill; ignore it.
        }
      }
    } catch {
      // No transcript yet.
    }
    if (options?.geminiRoot) {
      try {
        await store.backfillNative(options.geminiRoot, conversationId, options.cwd ?? "");
      } catch (error) {
        console.error(
          `[antigravity] could not backfill native transcript for ${conversationId}: ${describe(error)}`,
        );
      }
    }
    return store;
  }

  upsert(item: ProviderTimelineItem): void {
    const toStore =
      item.type === "assistant_message" && typeof item.text === "string"
        ? { ...item, text: cleanMarkdownMath(item.text) }
        : item;
    this.items.delete(toStore.id);
    this.items.set(toStore.id, toStore);

    while (this.items.size > MAX_ITEMS) {
      const oldest = this.items.keys().next();
      if (oldest.done) break;
      this.items.delete(oldest.value);
    }

    this.scheduleWrite();
  }

  delete(id: string): void {
    if (this.items.delete(id)) {
      this.scheduleWrite();
    }
  }

  list(): readonly ProviderTimelineItem[] {
    return [...this.items.values()];
  }

  /**
   * Imports turns from Antigravity's own transcript log into this store so that conversations
   * that existed in Antigravity before Paseo can be completely viewed and resumed in Paseo.
   * If this store already has items from recent Paseo turns, older items that precede the earliest
   * Paseo step are prepended, preserving full chronological history without duplication.
   */
  async backfillNative(geminiRoot: string, conversationId: string, cwd: string): Promise<boolean> {
    const filePath = nativeTranscriptPath(geminiRoot, conversationId);
    if (!existsSync(filePath)) return false;

    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      return false;
    }

    const lines = raw.split("\n");
    interface RawStep {
      step_index?: number;
      type?: string;
      content?: string;
      error?: string;
      tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
    }

    const entries: RawStep[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const decoded = JSON.parse(trimmed) as RawStep;
        if (decoded && typeof decoded.step_index === "number" && typeof decoded.type === "string") {
          entries.push(decoded);
        }
      } catch {}
    }

    if (entries.length === 0) return false;

    // Find min step index present in existing items
    let minStep = Infinity;
    for (const item of this.items.values()) {
      if (item.type === "tool_call" && typeof item.metadata?.stepIndex === "number") {
        if (item.metadata.stepIndex < minStep) minStep = item.metadata.stepIndex;
      }
      const match = /:(\d+)$/.exec(item.id);
      if (match) {
        const idx = Number.parseInt(match[1], 10);
        if (!Number.isNaN(idx) && idx < minStep) minStep = idx;
      }
    }

    // Find cutoff: highest USER_INPUT <= minStep, so we do not duplicate the turn that already ran in Paseo
    let cutoff = minStep;
    if (minStep !== Infinity) {
      for (const entry of entries) {
        if (entry.type === "USER_INPUT" && entry.step_index! <= minStep) {
          if (cutoff === minStep || entry.step_index! > cutoff) {
            cutoff = entry.step_index!;
          }
        }
      }
    }

    const byStep = new Map<number, RawStep>();
    for (const entry of entries) {
      byStep.set(entry.step_index!, entry);
    }

    // Identify aborted assistant responses within each turn (e.g. cut off by stream interruption)
    // where a subsequent retry in the same turn provided the complete answer.
    const abortedAssistantSteps = new Set<number>();
    let assistantStepsInTurn: number[] = [];
    let sawErrorInTurn = false;
    for (const entry of entries) {
      if (entry.type === "USER_INPUT") {
        assistantStepsInTurn = [];
        sawErrorInTurn = false;
      } else if (entry.type === "PLANNER_RESPONSE") {
        if (sawErrorInTurn) {
          for (const s of assistantStepsInTurn) abortedAssistantSteps.add(s);
          assistantStepsInTurn = [];
        }
        if (entry.content && entry.content.trim().length > 0) {
          assistantStepsInTurn.push(entry.step_index!);
        }
      } else if (entry.type === "ERROR_MESSAGE") {
        sawErrorInTurn = true;
      }
    }

    const imported: ProviderTimelineItem[] = [];
    for (const entry of entries) {
      const stepIndex = entry.step_index!;
      if (stepIndex >= cutoff) continue;

      if (entry.type === "USER_INPUT") {
        const text = cleanUserContent(entry.content ?? "");
        if (text.length > 0) {
          imported.push({
            type: "user_message",
            id: `agy:imported:user:${stepIndex}`,
            text,
          });
        }
      } else if (entry.type === "PLANNER_RESPONSE") {
        if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
          entry.tool_calls.forEach((call, index) => {
            if (!call || typeof call.name !== "string") return;
            const toolStepIndex = stepIndex + 1 + index;
            const res = byStep.get(toolStepIndex);
            const output = res && res.type === "GENERIC" ? res.content : undefined;
            const { parameters } = decodeArgs(call.args ?? {});
            const id = `agy:imported:tool:${toolStepIndex}`;
            const detail = mapToolDetail(
              call.name,
              { name: call.name, parameters, ...(output !== undefined ? { output } : {}) },
              cwd,
            );
            imported.push({
              type: "tool_call",
              id,
              callId: id,
              name: call.name,
              detail,
              metadata: { stepIndex: toolStepIndex, parameters: structuredClone(parameters) as JsonValue },
              status: output === undefined ? "running" : "completed",
              error: null,
            });
          });
        }
        const text = cleanMarkdownMath((entry.content ?? "").trim());
        if (text.length > 0 && !abortedAssistantSteps.has(stepIndex)) {
          imported.push({
            type: "assistant_message",
            id: `agy:imported:msg:${stepIndex}`,
            text,
          });
        }
      }
    }

    if (imported.length === 0) return false;

    // Prepend imported items before existing items
    const existing = [...this.items.values()];
    this.items.clear();
    for (const item of imported) {
      this.items.set(item.id, item);
    }
    for (const item of existing) {
      this.items.set(item.id, item);
    }

    while (this.items.size > MAX_ITEMS) {
      const oldest = this.items.keys().next();
      if (oldest.done) break;
      this.items.delete(oldest.value);
    }

    await this.flush();
    return true;
  }

  /** Serialise pending writes so a reload cannot interleave two writes to the same file. */
  async flush(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.writeChain = this.writeChain.then(() => this.write()).catch(() => undefined);
    await this.writeChain;
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.writeChain = this.writeChain.then(() => this.write()).catch(() => undefined);
    }, WRITE_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  }

  private async write(): Promise<void> {
    const path = this.path;
    const body = this.list()
      .map((item) => JSON.stringify(item))
      .join("\n");
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body.length > 0 ? `${body}\n` : "", "utf8");
    } catch (error) {
      console.error(`[antigravity] could not persist transcript: ${describe(error)}`);
    }
  }
}

function transcriptPath(conversationId: string): string {
  return pluginDataDir("transcripts", `${conversationId.replace(unsafePathChars, "_")}.jsonl`);
}

/** Path to Antigravity's own transcript inside its brain directory. */
export function nativeTranscriptPath(geminiRoot: string, conversationId: string): string {
  const fullPath = join(
    geminiRoot,
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  if (existsSync(fullPath)) {
    return fullPath;
  }
  return join(
    geminiRoot,
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/** Whether Antigravity CLI has a native transcript for the conversation. */
export function nativeTranscriptExists(geminiRoot: string, conversationId: string): boolean {
  return existsSync(nativeTranscriptPath(geminiRoot, conversationId));
}

/** Whether this plugin ever stored a timeline for the conversation. */
export function transcriptExists(conversationId: string): boolean {
  return existsSync(transcriptPath(conversationId));
}

function cleanUserContent(raw: string): string {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (match) return match[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
}

function parseBraces(str: string, startIdx: number): { content: string; endIdx: number } | null {
  if (str[startIdx] !== "{") return null;
  let depth = 0;
  for (let i = startIdx; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length && (str[i + 1] === "{" || str[i + 1] === "}")) {
      i++;
      continue;
    }
    if (str[i] === "{") depth++;
    else if (str[i] === "}") {
      depth--;
      if (depth === 0) return { content: str.slice(startIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function cleanMathInner(raw: string): string {
  let s = raw.trim();

  // Replace fractions: \frac{num}{den} and \dfrac{num}{den}
  let match: RegExpExecArray | null;
  while ((match = /\\d?frac\s*\{/.exec(s)) !== null) {
    const start = match.index;
    const afterCmd = start + match[0].length - 1;
    const num = parseBraces(s, afterCmd);
    if (!num) break;
    let afterNum = num.endIdx + 1;
    while (afterNum < s.length && /\s/.test(s[afterNum]!)) afterNum++;
    const den = parseBraces(s, afterNum);
    if (!den) break;

    let numStr = cleanMathInner(num.content);
    let denStr = cleanMathInner(den.content);

    if (/[\+\-]/.test(numStr)) numStr = `(${numStr})`;
    if (/[\+\-\*\/×÷]/.test(denStr)) denStr = `(${denStr})`;

    const replacement = `${numStr} / ${denStr}`;
    s = s.slice(0, start) + replacement + s.slice(den.endIdx + 1);
  }

  // Common arrows
  s = s.replace(/\\(?:longrightarrow|rightarrow|to)\b/g, "→");
  s = s.replace(/\\(?:longleftarrow|leftarrow)\b/g, "←");
  s = s.replace(/\\(?:Longrightarrow|Rightarrow)\b/g, "⇒");
  s = s.replace(/\\(?:Longleftarrow|Leftarrow)\b/g, "⇐");
  s = s.replace(/\\(?:longleftrightarrow|leftrightarrow)\b/g, "↔");
  s = s.replace(/\\uparrow\b/g, "↑");
  s = s.replace(/\\downarrow\b/g, "↓");

  // Math comparisons & operators
  s = s.replace(/\\equiv\b/g, "≡");
  s = s.replace(/\\(?:le|leq)\b/g, "≤");
  s = s.replace(/\\(?:ge|geq)\b/g, "≥");
  s = s.replace(/\\(?:neq|ne)\b/g, "≠");
  s = s.replace(/\\approx\b/g, "≈");
  s = s.replace(/\\sim\b/g, "~");
  s = s.replace(/\\times\b/g, "×");
  s = s.replace(/\\div\b/g, "÷");
  s = s.replace(/\\pm\b/g, "±");
  s = s.replace(/\\mp\b/g, "∓");
  s = s.replace(/\\cdot\b/g, "·");
  s = s.replace(/\\bullet\b/g, "•");
  s = s.replace(/\\(?:cdots|ldots|dots)\b/g, "...");
  s = s.replace(/\\sum\b/g, "∑");
  s = s.replace(/\\prod\b/g, "∏");
  s = s.replace(/\\int\b/g, "∫");
  s = s.replace(/\\infty\b/g, "∞");
  s = s.replace(/\\partial\b/g, "∂");
  s = s.replace(/\\nabla\b/g, "∇");
  s = s.replace(/\\in\b/g, "∈");
  s = s.replace(/\\notin\b/g, "∉");

  // Greek letters
  s = s.replace(/\\alpha\b/g, "α");
  s = s.replace(/\\beta\b/g, "β");
  s = s.replace(/\\gamma\b/g, "γ");
  s = s.replace(/\\delta\b/g, "δ");
  s = s.replace(/\\epsilon\b/g, "ε");
  s = s.replace(/\\theta\b/g, "θ");
  s = s.replace(/\\lambda\b/g, "λ");
  s = s.replace(/\\mu\b/g, "μ");
  s = s.replace(/\\pi\b/g, "π");
  s = s.replace(/\\sigma\b/g, "σ");
  s = s.replace(/\\tau\b/g, "τ");
  s = s.replace(/\\phi\b/g, "φ");
  s = s.replace(/\\omega\b/g, "ω");
  s = s.replace(/\\Delta\b/g, "Δ");
  s = s.replace(/\\Sigma\b/g, "Σ");
  s = s.replace(/\\Omega\b/g, "Ω");

  // Sizing and spacing
  s = s.replace(/\\(?:left|right)\./g, "");
  s = s.replace(/\\(?:left|right)\b/g, "");
  s = s.replace(/\\(?:big|Big|bigg|Bigg)\b/g, "");
  s = s.replace(/\\(?:quad|qquad)\b/g, " ");
  s = s.replace(/\\[,;:!]/g, " ");

  // Roots
  s = s.replace(/\\sqrt\[([^\]]*)\]\s*\{([^}]*)\}/g, "$1√($2)");
  s = s.replace(/\\sqrt\s*\{([^}]*)\}/g, "√($1)");

  // Escaped symbols in LaTeX
  s = s.replace(/\\\$/g, "$");
  s = s.replace(/\\(?=\d)/g, "$");
  s = s.replace(/\\%/g, "%");
  s = s.replace(/\\_/g, "_");
  s = s.replace(/\\\{/g, "{");
  s = s.replace(/\\\}/g, "}");
  s = s.replace(/\\&/g, "&");
  s = s.replace(/\\#/g, "#");

  // LaTeX text / font styling (loop to handle nested)
  while (/\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|operatorname)\s*\{/.test(s)) {
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|operatorname)\s*\{([^}]*)\}/g, "$1");
  }
  s = s.replace(/\\texttt\{([^}]*)\}/g, "`$1`");

  // Strip braces on exponents/subscripts like 10^{6} -> 10^6
  s = s.replace(/\^\{([^}]*)\}/g, "^$1");
  s = s.replace(/_\{([^}]*)\}/g, "_$1");

  // Clean any remaining unknown \command -> command
  s = s.replace(/\\([a-zA-Z]+)\b/g, "$1");

  return s.trim();
}

/**
 * Normalizes `<br>` line breaks inside Markdown table rows into Unicode line
 * separators (`\u2028`). Paseo's markdown HTML preprocessor converts `<br>` into `\n`,
 * which breaks single-line GFM table rows and scrambles table column alignments.
 * Code blocks and inline code spans are preserved intact.
 */
export function cleanMarkdownTables(text: string): string {
  if (!text || !text.includes("|") || !/<br\s*\/?>/i.test(text)) return text;

  const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      const lines = part.split("\n");
      const cleaned = lines.map((line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
          return line.replace(/<br\s*\/?>/gi, "\u2028");
        }
        return line;
      });
      return cleaned.join("\n");
    })
    .join("");
}

/**
 * Normalizes unrendered LaTeX math notation (such as `$$\text{Cost} = \frac{A}{B}$$`,
 * `$\rightarrow$`, `$24,500\text{ ms}$`, or `$> 85\%$`) and table line breaks generated
 * by models into clean Unicode and standard Markdown text for Paseo.
 * Code blocks and inline code spans are preserved intact.
 */
export function cleanMarkdownMath(text: string): string {
  if (!text) return text;

  let cleanedText = text;
  if (cleanedText.includes("|") && /<br\s*\/?>/i.test(cleanedText)) {
    cleanedText = cleanMarkdownTables(cleanedText);
  }

  if (!cleanedText.includes("$")) return cleanedText;

  // Split by code blocks (```...```) and inline code (`...`) to preserve them intact
  const parts = cleanedText.split(/(```[\s\S]*?```|`[^`\n]*`)/g);

  return parts
    .map((part, index) => {
      // Odd indexes are code blocks or inline code spans
      if (index % 2 === 1) return part;

      // 1. First process block / display math: $$ ... $$
      let cleaned = part.replace(/\$\$([\s\S]+?)\$\$/g, (_match, inner) => {
        return cleanMathInner(inner);
      });

      // 2. Process inline math: $ ... $
      cleaned = cleaned.replace(/\$(?!\s)((?:\\\$|[^\$\n])+?)(?<!\s)\$(?!\d)/g, (_match, inner) => {
        return cleanMathInner(inner);
      });

      return cleaned;
    })
    .join("");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
