import { describe, expect, it } from "vitest";

import { previewIsPartial, toolDetailPreview } from "../../tool-summary.ts";
import { decodeGrokBashOutput } from "./grok-bash-output.ts";
import { GROK_SUPPORT } from "./grok.ts";

const bytes = (text: string) => [...Buffer.from(text)];

describe("Grok Bash calls", () => {
  const result = { sessionUpdate: "tool_call_update", toolCallId: "cmd", rawOutput: bytes("OK") };

  it.each(["completed", "failed"])("forgets the call after its %s update and keeps drivers independent", (status) => {
    const filter = GROK_SUPPORT.updateFilter!(new Map());
    const other = GROK_SUPPORT.updateFilter!(new Map());
    const start = { ...result, title: "run_terminal_command", status: "in_progress" };
    expect(filter(start)?.rawOutput).toBe("OK");
    expect(other(result)).toBe(result);
    expect(filter({ ...result, status })?.rawOutput).toBe("OK");
    expect(filter(result)).toBe(result);
  });

  it("leaves other updates alone, even with a reused or missing id", () => {
    const filter = GROK_SUPPORT.updateFilter!(new Map());
    const bash = { sessionUpdate: "tool_call", title: "Bash", toolCallId: "cmd" };
    filter(bash);
    const message = { ...bash, sessionUpdate: "agent_message_chunk", content: [65] };
    expect(filter(message)).toBe(message);
    const search = { ...result, title: "Search", kind: "search" };
    expect(filter(search)).toBe(search);
    expect(filter(result)).toBe(result);
    for (const title of ["Read", "Search", "mcp__tools__Bash"]) {
      filter(bash);
      const other = { ...bash, title, kind: "other", rawOutput: { output: [65, 66, 67, 68, 69], lineNumbers: [10, 20, 30] } };
      expect(filter(other)).toBe(other);
      expect(filter(result)).toBe(result);
    }
    filter({ sessionUpdate: "tool_call", kind: "execute" });
    const unkeyed = { sessionUpdate: "tool_call_update", rawOutput: [65] };
    expect(filter(unkeyed)).toBe(unkeyed);
  });
});

describe("Grok Bash output", () => {
  it("decodes stream fields and content blocks only, leaving the wire update and direct previews intact", () => {
    const text = "café 完了 🐭\n";
    const output = bytes(text);
    const rawOutput = { output, stderr: [], content: output, exit_code: 0, lineNumbers: [10, 20, 30], metadata: { output } };
    const content = [{ content: { stdout: output } }, { type: "image", data: output }, { error: { stderr: output } }];
    const update = { rawInput: { output }, rawOutput, content };
    expect(decodeGrokBashOutput(update)).toEqual({
      rawInput: { output }, rawOutput: { ...rawOutput, output: text, stderr: "", content: text },
      content: [{ content: { stdout: text } }, content[1], { error: { stderr: text } }],
    });
    expect(decodeGrokBashOutput({ content: output })).toEqual({ content: text });
    expect(rawOutput.output).toBe(output);
    expect(JSON.parse(toolDetailPreview(rawOutput)!)).toEqual(rawOutput);
  });

  it("leaves malformed arrays, sparse bytes and empty content lists intact", () => {
    const sparse = [65, 66, 67];
    delete sparse[1];
    for (const input of [[65, -1], [65, 256], [65, 1.5], [65, "66"], [NaN], sparse]) {
      const update = { rawOutput: { stdout: input }, content: input };
      expect(decodeGrokBashOutput(update)).toBe(update);
    }
    expect(decodeGrokBashOutput({ content: [], rawOutput: [] })).toEqual({ content: [], rawOutput: [] });
    const blocks = { content: [{ type: "content", content: { type: "text", text: "already decoded" } }] };
    expect(decodeGrokBashOutput(blocks)).toBe(blocks);
  });

  it("keeps shell whitespace and ANSI escapes but omits binary controls and invalid UTF-8", () => {
    const stdout = "\u001b[32mPASS\u001b[0m\n\t\r";
    expect(decodeGrokBashOutput({ rawOutput: { stdout: bytes(stdout) } })).toEqual({ rawOutput: { stdout } });
    const controls = [0, 7, 8, 11, 12, 26, 28, 31, 127, 128, 159].map((code) => bytes(String.fromCharCode(code)));
    for (const stderr of [...controls, [0xc3, 0x28], [0xf0, 0x9f], [255]]) {
      expect(decodeGrokBashOutput({ rawOutput: { stderr } })).toEqual({ rawOutput: { stderr: "[binary content omitted]" } });
    }
  });

  it("shares a byte budget across streams and content, including rejected binary data", () => {
    const stdout = "界".repeat(85_333);
    const rawOutput = { stdout: bytes(stdout), stderr: [65] };
    expect(decodeGrokBashOutput({ rawOutput, content: [66] })).toEqual({
      rawOutput: { stdout, stderr: "A" }, content: "[large content omitted]",
    });
    expect(decodeGrokBashOutput({ rawOutput: Array(255_999).fill(0), content: [65, 66] })).toEqual({
      rawOutput: "[binary content omitted]", content: "[large content omitted]",
    });
    expect(decodeGrokBashOutput({ rawOutput: Array(256_001).fill(65), content: [65] })).toEqual({
      rawOutput: "[large content omitted]", content: "A",
    });
  });

  it("marks redaction alone as partial, including streams beside name/value pairs and in errors", () => {
    const stderr = bytes("denied ghp_" + "a".repeat(36));
    const content = [{ name: "step", value: "build", stderr }, { error: { stderr } }];
    const shown = toolDetailPreview(decodeGrokBashOutput({ content }).content)!;
    const [step, failure] = JSON.parse(shown);
    expect(step.stderr).toBe("denied «redacted 40 chars»");
    expect(JSON.parse(failure.error).stderr).toBe(step.stderr);
    expect(previewIsPartial(shown)).toBe(true);
  });

  it("keeps the normal preview rules for structured secrets and shortening alone", () => {
    const json = JSON.stringify({ message: "done", password: "tiny" });
    const preview = (text: string) => toolDetailPreview(decodeGrokBashOutput({ rawOutput: bytes(text) }).rawOutput)!;
    expect(preview(json)).toBe(toolDetailPreview(json));
    expect(preview(json)).not.toContain("tiny");
    expect(previewIsPartial(preview("x".repeat(6_000)))).toBe(false);
    expect(previewIsPartial(preview("x".repeat(6_001)))).toBe(true);
  });
});
