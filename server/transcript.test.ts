import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TranscriptStore, nativeTranscriptPath, cleanMarkdownMath, cleanMarkdownTables } from "./transcript";

const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "antigravity-transcript-"));
  homes.push(home);
  process.env.PASEO_HOME = home;
  return home;
}

function transcriptFile(home: string, conversationId: string): string {
  return join(home, "plugin-data", "antigravity-cli", "transcripts", `${conversationId}.jsonl`);
}

afterEach(() => {
  delete process.env.PASEO_HOME;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("TranscriptStore", () => {
  it("keeps writing to the home it was created under", async () => {
    const first = makeHome();
    const store = new TranscriptStore("conv-1");
    store.upsert({ type: "assistant_message", id: "a1", text: "hello" });

    // Writes are debounced, so a store can outlive the session that created it. Resolving the path
    // per write would file its rows under whatever home is set by then, which is how one test's
    // transcript used to overwrite the next one's.
    const second = makeHome();
    await store.flush();

    expect(JSON.parse(readFileSync(transcriptFile(first, "conv-1"), "utf8").trim())).toMatchObject({
      id: "a1",
      text: "hello",
    });
    expect(existsSync(transcriptFile(second, "conv-1"))).toBe(false);
  });

  it("imports turns from an existing Antigravity brain transcript", async () => {
    const home = makeHome();
    const geminiRoot = mkdtempSync(join(tmpdir(), "antigravity-gemini-"));
    homes.push(geminiRoot);

    const nativeFile = nativeTranscriptPath(geminiRoot, "conv-2");
    mkdirSync(join(geminiRoot, "antigravity-cli", "brain", "conv-2", ".system_generated", "logs"), {
      recursive: true,
    });

    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nWhat is this repo?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>xyz</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"ls -la"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        content: "total 0\nfile1.txt",
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        content: "This repo contains a simulator.",
      }),
    ];
    writeFileSync(nativeFile, `${lines.join("\n")}\n`, "utf8");

    const store = await TranscriptStore.load("conv-2", { geminiRoot, cwd: "/app" });
    const items = store.list();

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      type: "user_message",
      text: "What is this repo?",
    });
    expect(items[1]).toMatchObject({
      type: "tool_call",
      name: "run_command",
      status: "completed",
    });
    expect(items[2]).toMatchObject({
      type: "assistant_message",
      text: "This repo contains a simulator.",
    });

    // Verify it was written to disk so subsequent reads have it
    expect(existsSync(transcriptFile(home, "conv-2"))).toBe(true);
  });

  it("prepends earlier history before existing Paseo items without duplicating", async () => {
    makeHome();
    const geminiRoot = mkdtempSync(join(tmpdir(), "antigravity-gemini-"));
    homes.push(geminiRoot);

    const nativeFile = nativeTranscriptPath(geminiRoot, "conv-3");
    mkdirSync(join(geminiRoot, "antigravity-cli", "brain", "conv-3", ".system_generated", "logs"), {
      recursive: true,
    });

    const nativeLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "<USER_REQUEST>first question</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "first answer",
      }),
      JSON.stringify({
        step_index: 10,
        type: "USER_INPUT",
        content: "<USER_REQUEST>second question</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        content: "second answer",
      }),
    ];
    writeFileSync(nativeFile, `${nativeLines.join("\n")}\n`, "utf8");

    // Existing store already has the second turn from today
    const store = new TranscriptStore("conv-3");
    store.upsert({ type: "user_message", id: "user:today", text: "second question" });
    store.upsert({
      type: "assistant_message",
      id: "agy:msg:today:11",
      text: "second answer from live turn",
    });
    await store.flush();

    // Now reload with native backfill enabled
    const reloaded = await TranscriptStore.load("conv-3", { geminiRoot, cwd: "/app" });
    const items = reloaded.list();

    // Should have 4 items: the 2 earlier items, followed by the 2 existing items
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({ type: "user_message", text: "first question" });
    expect(items[1]).toMatchObject({ type: "assistant_message", text: "first answer" });
    expect(items[2]).toMatchObject({ type: "user_message", id: "user:today", text: "second question" });
    expect(items[3]).toMatchObject({
      type: "assistant_message",
      id: "agy:msg:today:11",
      text: "second answer from live turn",
    });
  });

  it("normalizes LaTeX math and arrows in assistant messages on upsert and load", async () => {
    const home = makeHome();
    const store = new TranscriptStore("conv-math");
    store.upsert({
      type: "assistant_message",
      id: "a1",
      text: "Go to **Admin** $\\rightarrow$ **Configuration Profiles**.",
    });
    await store.flush();

    expect(store.list()[0]).toMatchObject({
      type: "assistant_message",
      text: "Go to **Admin** → **Configuration Profiles**.",
    });

    const reloaded = await TranscriptStore.load("conv-math");
    expect(reloaded.list()[0]).toMatchObject({
      type: "assistant_message",
      text: "Go to **Admin** → **Configuration Profiles**.",
    });
  });
});

describe("cleanMarkdownMath", () => {
  it("converts LaTeX arrows to unicode arrows", () => {
    expect(
      cleanMarkdownMath(
        "Go to **Admin** $\\rightarrow$ **Configuration Profiles** $\\rightarrow$ **Threshold and Availability**.",
      ),
    ).toBe("Go to **Admin** → **Configuration Profiles** → **Threshold and Availability**.");

    expect(cleanMarkdownMath("A $\\to$ B $\\leftarrow$ C $\\Rightarrow$ D $\\leftrightarrow$ E")).toBe(
      "A → B ← C ⇒ D ↔ E",
    );
  });

  it("converts LaTeX units, comparisons, and symbols", () => {
    expect(cleanMarkdownMath("Trouble $> 85\\%$, Critical $> 95\\%$")).toBe("Trouble > 85%, Critical > 95%");
    expect(cleanMarkdownMath("Wait time is **$24,500\\text{ ms}$**")).toBe("Wait time is **24,500 ms**");
    expect(cleanMarkdownMath("hamburger icon ($\\equiv$)")).toBe("hamburger icon (≡)");
    expect(cleanMarkdownMath("Range $0 \\le t < 120\\text{s}$")).toBe("Range 0 ≤ t < 120s");
  });

  it("converts block formulas, fractions, and long arrows", () => {
    expect(
      cleanMarkdownMath(
        "$$\\text{Request Cost (USD)} = \\frac{\\text{total\\_credits}}{1000}$$",
      ),
    ).toBe("Request Cost (USD) = total_credits / 1000");

    expect(
      cleanMarkdownMath(
        "$$\\text{Frontier} \\longrightarrow \\text{Standard (model-b)} \\longrightarrow \\text{Open (model-c)}$$",
      ),
    ).toBe("Frontier → Standard (model-b) → Open (model-c)");

    expect(
      cleanMarkdownMath(
        "$$\\text{Cost} = \\frac{\\text{cacheWritePrice} \\times \\text{tokens}}{10^6} + \\frac{\\text{cacheReadPrice} \\times \\text{tokens}}{10^6}$$",
      ),
    ).toBe("Cost = cacheWritePrice × tokens / 10^6 + cacheReadPrice × tokens / 10^6");
  });

  it("converts inline token formulas and escaped currency in math", () => {
    expect(
      cleanMarkdownMath(
        "$\\text{inputTokens} = \\text{prompt\\_tokens} - \\text{cacheRead} - \\text{cacheWrite}$",
      ),
    ).toBe("inputTokens = prompt_tokens - cacheRead - cacheWrite");

    expect(cleanMarkdownMath("- $\\text{outputTokens} = \\text{completion\\_tokens}$")).toBe(
      "- outputTokens = completion_tokens",
    );

    expect(cleanMarkdownMath("- $\\text{totalCost} = \\text{upstream cost in USD}$")).toBe(
      "- totalCost = upstream cost in USD",
    );

    expect(
      cleanMarkdownMath("* Input: 2 tokens $\\times \\$2.00\\text{/M} = \\$0.000004$"),
    ).toBe("* Input: 2 tokens × $2.00/M = $0.000004");
  });

  it("preserves code blocks and inline code containing dollar signs", () => {
    const code = "```bash\necho $VAR $\\rightarrow$ $PATH\n```\nHere is `$NOT_TOUCHED` and $\\rightarrow$.";
    expect(cleanMarkdownMath(code)).toBe(
      "```bash\necho $VAR $\\rightarrow$ $PATH\n```\nHere is `$NOT_TOUCHED` and →.",
    );
  });

  it("preserves currency and standard text", () => {
    expect(cleanMarkdownMath("It costs $10 and $20 for the tickets.")).toBe(
      "It costs $10 and $20 for the tickets.",
    );
    expect(cleanMarkdownMath("Price is $5.99 each.")).toBe("Price is $5.99 each.");
  });

  it("normalizes <br> inside markdown table rows to unicode line separators", () => {
    const table = [
      "| Option | Pros | Cons | When to Use |",
      "| :--- | :--- | :--- | :--- |",
      "| **Option A** | • **Fast setup:** Works out of the box.<br>• Minimal overhead. | • Requires **extra configuration**... | When starting a new project. |",
    ].join("\n");

    const cleaned = cleanMarkdownMath(table);
    expect(cleaned).toContain("\u2028");
    expect(cleaned).not.toContain("<br>");
    expect(cleaned.split("\n")).toHaveLength(3);
  });

  it("preserves <br> outside tables and code blocks containing <br>", () => {
    const outside = "Paragraph with line break<br>and text.";
    expect(cleanMarkdownTables(outside)).toBe("Paragraph with line break<br>and text.");

    const code = "```markdown\n| A | B<br>C |\n```";
    expect(cleanMarkdownTables(code)).toBe("```markdown\n| A | B<br>C |\n```");
  });
});
