import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import type { ProcessSample } from "../drivers/acp/quiet-status.ts";
import { commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { LiveSteps, outputTail, TAIL_FRAME_MS } from "./live-steps.ts";
import type { ProgressEvent } from "./progress-gate.ts";

const NOTICE = 60_000;
let clock = 0;
let offered: ProgressEvent[];
let samples: ProcessSample[];
let sampled: Array<{ pid: number; since: number }>;
let steps: LiveSteps;

const base = (provider: string, extra: Partial<RuntimeEvent> = {}) => ({
  eventId: `e${Math.random()}`, provider, providerInstanceId: provider, threadId: "t1", turnId: "turn-1", createdAt: "2026-10-28T12:00:00.000Z", ...extra,
});
const started = (provider: string, itemId: string, call: { title: string; summary?: string; input?: string }) =>
  ({ ...base(provider, { itemId }), type: "item.started", itemType: "tool", ...call }) as RuntimeEvent;
const bash = (command: string, itemId = "call-1") =>
  started("claudeAgent", itemId, { title: "Bash", summary: commandSummary({ command }), input: toolDetailPreview({ command }) });

beforeEach(() => {
  vi.useFakeTimers();
  clock = 1_000_000;
  offered = [];
  samples = [];
  sampled = [];
  steps = new LiveSteps({
    offer: (event) => offered.push(event),
    enginePid: (event) => (event.providerInstanceId === "claudeAgent" ? 4242 : undefined),
    sample: async (pid, since) => {
      sampled.push({ pid, since });
      return samples.shift() ?? { cpuMs: null, connections: null };
    },
    now: () => clock,
    noticeMs: () => NOTICE,
    tickMs: () => 15_000,
  });
});

afterEach(() => {
  steps.stop();
  vi.useRealTimers();
});

const last = () => offered.at(-1)!;

describe("LiveSteps: what the call works on", () => {
  it("stamps the start event with its step and sends the status line's frame for it", () => {
    const event = bash("cd ~/acme && OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz python3 scrape.py --pages 40");
    const stamped = steps.observe(event, false);
    expect(stamped).toMatchObject({ step: { activity: "command", target: "scrape.py" } });
    expect(offered).toEqual([]);
    steps.announce(stamped);
    expect(last()).toMatchObject({ type: "turn.progress", itemId: "call-1", activity: "command", target: "scrape.py", turnId: "turn-1" });
    expect(last().detail).toBe("cd ~/acme && OPENAI_API_KEY=… python3 scrape.py --pages 40");
    expect(JSON.stringify(offered)).not.toContain("sk-proj");
  });

  it("reads Claude, Codex and ACP calls through the same path", () => {
    const codex = "/bin/zsh -lc 'pnpm test'";
    steps.announce(steps.observe(started("codex", "codex-1", { title: codex, summary: commandSummary({ command: codex }), input: toolDetailPreview({ command: codex, cwd: "/w" }) }), false));
    expect(last()).toMatchObject({ provider: "codex", activity: "command", target: "pnpm test" });
    steps.announce(steps.observe(started("acpAgent", "acp-1", { title: "web_fetch", input: toolDetailPreview({ url: "https://www.linkedin.com/in/ada" }) }), false));
    expect(last()).toMatchObject({ provider: "acpAgent", activity: "fetch", target: "linkedin.com" });
    steps.announce(steps.observe(started("claudeAgent", "cl-1", { title: "WebSearch", input: toolDetailPreview({ query: "Acme construction leads" }) }), false));
    expect(last()).toMatchObject({ activity: "web", target: "Acme construction leads" });
  });

  it("leaves a call it cannot name as it was", () => {
    const event = started("claudeAgent", "ask-1", { title: "mcp__agents__ask_bot", input: toolDetailPreview({ bot: "Kai" }) });
    expect(steps.observe(event, false)).toBe(event);
    steps.announce(event);
    expect(offered).toEqual([]);
  });

  it("gives an engine's own report about the call the call's words, and leaves other calls' reports alone", () => {
    steps.observe(bash("python3 scrape.py"), false);
    const own = { ...base("claudeAgent", { itemId: "call-1" }), type: "turn.progress", activity: "tool", tool: "Bash", bytes: 40 } as ProgressEvent;
    expect(steps.progress(own)).toMatchObject({ activity: "command", target: "scrape.py", bytes: 40 });
    expect(steps.progress(own).tool).toBeUndefined();
    const other = { ...own, itemId: "call-9" } as ProgressEvent;
    expect(steps.progress(other)).toBe(other);
  });

  it("stamps and announces a call whose target arrives on item.updated, then refines it while keeping output tail", () => {
    const start = started("acpAgent", "acp-upd-1", { title: "shell", input: toolDetailPreview({ cwd: "/w" }) });
    expect(steps.observe(start, false)).toBe(start);
    steps.announce(start);
    expect(offered).toEqual([]);

    const secret = "sk-proj-" + "a".repeat(30);
    const firstCmd = "OPENAI_API_KEY=" + secret + " grep -n foo notes.md";
    const updated1 = steps.observe({ ...base("acpAgent", { itemId: "acp-upd-1" }), type: "item.updated", itemType: "tool", title: "grep -n foo notes.md", summary: commandSummary({ command: firstCmd }), input: toolDetailPreview({ command: firstCmd }) } as RuntimeEvent, false);
    expect(updated1).toMatchObject({ step: { activity: "command", target: "grep foo" } });
    steps.announce(updated1);
    expect(last()).toMatchObject({ type: "turn.progress", itemId: "acp-upd-1", activity: "command", target: "grep foo", detail: "OPENAI_API_KEY=… grep -n foo notes.md" });
    expect(JSON.stringify(offered)).not.toContain(secret);

    steps.output({ ...base("acpAgent", { itemId: "acp-upd-1" }), type: "item.output", itemType: "tool", text: "match line 1\n" } as Extract<RuntimeEvent, { type: "item.output" }>);
    const updated2 = steps.observe({ ...base("acpAgent", { itemId: "acp-upd-1" }), type: "item.updated", itemType: "tool", title: "pnpm test", summary: commandSummary({ command: "pnpm test" }) } as RuntimeEvent, false);
    steps.announce(updated2);
    expect(last()).toMatchObject({ itemId: "acp-upd-1", target: "pnpm test", tail: ["match line 1"] });

    steps.observe({ ...base("acpAgent", { itemId: "acp-upd-1" }), type: "item.completed", itemType: "tool", ok: true } as RuntimeEvent, false);
    const own = { ...base("acpAgent", { itemId: "acp-upd-1" }), type: "turn.progress", activity: "command" } as ProgressEvent;
    expect(steps.progress(own)).toBe(own);
  });
});

describe("LiveSteps: a long call's sign of life", () => {
  it("says nothing before the quiet notice, then what the call's processes show, once per change", async () => {
    steps.announce(steps.observe(bash("python3 scrape.py"), false));
    offered = [];
    clock += NOTICE - 1;
    await steps.tick();
    expect(sampled).toEqual([]);
    clock += 1;
    samples.push({ cpuMs: 1_000, connections: 1 });
    await steps.tick();
    expect(sampled).toEqual([{ pid: 4242, since: 1_000_000 }]);
    expect(last().quiet).toEqual({ kind: "network" });
    clock += 15_000;
    samples.push({ cpuMs: 9_000, connections: 0 });
    await steps.tick();
    expect(last().quiet).toEqual({ kind: "busy" });
    clock += 15_000;
    samples.push({ cpuMs: 9_050, connections: 0 });
    await steps.tick();
    expect(last().quiet).toEqual({ kind: "idle" });
    const sent = offered.length;
    clock += 15_000;
    samples.push({ cpuMs: 9_060, connections: 0 });
    await steps.tick();
    expect(offered).toHaveLength(sent);
    expect(last()).toMatchObject({ target: "scrape.py", activity: "command" });
  });

  it("does not guess for an engine with no process of its own", async () => {
    steps.announce(steps.observe(started("openaiChat", "x-1", { title: "Bash", summary: "python3 scrape.py", input: "{}" }), false));
    clock += NOTICE;
    await steps.tick();
    expect(sampled).toEqual([]);
    expect(offered.every((frame) => frame.quiet === undefined)).toBe(true);
  });

  it("shows a running command's last lines at most once a second, and its last output once it has run a while", () => {
    steps.announce(steps.observe(bash("pnpm test", "c1"), false));
    const out = (text: string) => steps.output({ ...base("claudeAgent", { itemId: "c1" }), type: "item.output", itemType: "tool", text } as Extract<RuntimeEvent, { type: "item.output" }>);
    out("RUN  v3\n ✓ src/a.test.ts (3)\n");
    expect(last().tail).toEqual(["RUN  v3", "✓ src/a.test.ts (3)"]);
    expect(last().quiet).toBeUndefined();
    const sent = offered.length;
    out(" ✓ src/b.test.ts (5)\n");
    out(" ✓ src/c.test.ts (1)\n");
    expect(offered).toHaveLength(sent);
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(offered).toHaveLength(sent + 1);
    expect(last().tail).toEqual(["✓ src/b.test.ts (5)", "✓ src/c.test.ts (1)"]);
    clock += NOTICE;
    out("export TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 done\n");
    expect(last().quiet).toEqual({ kind: "output", at: clock });
    expect(JSON.stringify(last().tail)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
  });

  it("keeps credentials spanning chunks past 8 KB masked and preserves PEM masking when BEGIN scrolls off", () => {
    steps.announce(steps.observe(bash("cat secrets", "c-stream"), false));
    const out = (text: string) => steps.output({ ...base("claudeAgent", { itemId: "c-stream" }), type: "item.output", itemType: "tool", text } as Extract<RuntimeEvent, { type: "item.output" }>);
    const prefix = "sk-" + "x".repeat(24);
    const suffix = "-continuation-material";
    out("log line\n".repeat(1_000) + prefix);
    expect(last().tail).toEqual(["log line", `«redacted ${prefix.length} chars»`]);
    out(suffix + "\n");
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(last().tail).toEqual(["log line", `«redacted ${(prefix + suffix).length} chars»`]);
    expect(JSON.stringify(last().tail)).not.toContain("continuation-material");

    out("-----BEGIN PRIVATE KEY-----\n" + "MIIEsecretkeyline\n".repeat(600));
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(JSON.stringify(last().tail)).not.toContain("MIIEsecretkeyline");
    expect(last().tail).toEqual(["-----BEGIN PRIVATE KEY-----", expect.stringMatching(/^«redacted \d+ chars»$/)]);

    out("-----END PRIVATE KEY-----\nall done\n");
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(JSON.stringify(last().tail)).not.toContain("MIIEsecretkeyline");
    expect(last().tail).toEqual(["-----END PRIVATE KEY-----", "all done"]);
  });

  it("drops partial tokens and context-dependent secrets when a newline-free line exceeds 16 KB", () => {
    steps.announce(steps.observe(bash("cat huge-line", "c-single"), false));
    const out = (text: string, whole = false) =>
      steps.output({ ...base("claudeAgent", { itemId: "c-single" }), type: "item.output", itemType: "tool", text, whole } as Extract<RuntimeEvent, { type: "item.output" }>);

    const token = "sk-ant-secret0123456789TRAIL987654321";
    const tailAfter = ` safe-status ${"y".repeat(8_170)}`;
    const lineCrossingToken = `${"a".repeat(9_000)} ${token.slice(0, 12)}${token.slice(12)}${tailAfter}`;
    out(lineCrossingToken, true);
    expect(JSON.stringify(last().tail)).not.toContain("TRAIL987654321");
    expect(last().tail?.[0]).toContain("safe-status");

    clock += TAIL_FRAME_MS;
    const bearerOpaque = "opaqueBearerSecret987654321";
    const afterBearer = ` ${bearerOpaque} after-bearer ${"z".repeat(8_150)}`;
    const lineAtBearerSpace = `${"b".repeat(9_000)} Authorization: Bearer${afterBearer}`;
    out(lineAtBearerSpace, true);
    expect(JSON.stringify(last().tail)).not.toContain(bearerOpaque);
    expect(last().tail?.[0]).toContain("after-bearer");

    clock += TAIL_FRAME_MS;
    const noSpaceSecret = "sk-ant-nospace1234567890LEAKTAIL";
    out(`${"x".repeat(9_000)}${noSpaceSecret}${"q".repeat(8_500)}`, true);
    expect(JSON.stringify(last().tail ?? [])).not.toContain("LEAKTAIL");
    out("MORELEAKTAIL recovered-ok\n");
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(JSON.stringify(last().tail)).not.toContain("MORELEAKTAIL");
    expect(last().tail).toEqual(["recovered-ok"]);
  });

  it("preserves PEM header detection when a header is split across chunks after a >16 KB newline-free prefix", () => {
    const header = "-----BEGIN PRIVATE KEY-----";
    const lastFor = (itemId: string) => offered.filter((event) => event.itemId === itemId).at(-1)!;
    const splitPoints = [8, 10, 11, 18, 22];
    splitPoints.forEach((splitAt, idx) => {
      const id = `c-pem-split-${idx}`;
      steps.announce(steps.observe(bash("cat key", id), false));
      const out = (text: string) =>
        steps.output({ ...base("claudeAgent", { itemId: id }), type: "item.output", itemType: "tool", text } as Extract<RuntimeEvent, { type: "item.output" }>);
      out(`${"!".repeat(17_000)}${header.slice(0, splitAt)}`);
      clock += TAIL_FRAME_MS;
      out(`${header.slice(splitAt)}\nMIIEfixturematerial${idx}\n-----END PRIVATE KEY-----\n`);
      clock += TAIL_FRAME_MS;
      vi.advanceTimersByTime(TAIL_FRAME_MS);
      expect(JSON.stringify(lastFor(id).tail ?? [])).not.toContain(`MIIEfixturematerial${idx}`);
    });

    steps.announce(steps.observe(bash("cat config.env", "c-env-pem"), false));
    const envOut = (text: string, whole = false) =>
      steps.output({ ...base("claudeAgent", { itemId: "c-env-pem" }), type: "item.output", itemType: "tool", text, whole } as Extract<RuntimeEvent, { type: "item.output" }>);
    envOut(`CONFIG=${"!".repeat(17_000)}-----BEGIN`, true);
    clock += TAIL_FRAME_MS;
    envOut(" PRIVATE KEY-----MIIEinline-----END PRIVATE KEY-----opaque-config-secret\n");
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(lastFor("c-env-pem").tail).toEqual(["CONFIG=…"]);
    expect(JSON.stringify(lastFor("c-env-pem").tail)).not.toContain("MIIEinline");
    expect(JSON.stringify(lastFor("c-env-pem").tail)).not.toContain("opaque-config-secret");

    envOut(`CONFIG=${"!".repeat(17_000)}-----BEGIN`, true);
    clock += TAIL_FRAME_MS;
    envOut(" PRIVATE KEY-----\nMIIEmultilineBody\n");
    clock += TAIL_FRAME_MS;
    vi.advanceTimersByTime(TAIL_FRAME_MS);
    expect(JSON.stringify(lastFor("c-env-pem").tail)).not.toContain("MIIEmultilineBody");
    expect(lastFor("c-env-pem").tail).toEqual(["-----BEGIN PRIVATE KEY-----", expect.stringMatching(/^«redacted \d+ chars»$/)]);
  });

  it("forgets a call when it ends, and everything when its turn ends", async () => {
    steps.announce(steps.observe(bash("python3 scrape.py", "a"), false));
    steps.announce(steps.observe(bash("python3 other.py", "b"), false));
    steps.observe({ ...base("claudeAgent", { itemId: "a" }), type: "item.completed", itemType: "tool", ok: true } as RuntimeEvent, false);
    const own = { ...base("claudeAgent", { itemId: "a" }), type: "turn.progress", activity: "command" } as ProgressEvent;
    expect(steps.progress(own)).toBe(own);
    steps.observe({ ...base("claudeAgent"), type: "turn.completed", ok: true } as RuntimeEvent, true);
    offered = [];
    clock += NOTICE * 2;
    await steps.tick();
    expect(sampled).toEqual([]);
    expect(offered).toEqual([]);
  });
});

describe("outputTail", () => {
  it("masks a multiline credential before selecting the last two lines", () => {
    const tail = outputTail("-----BEGIN PRIVATE KEY-----\nfixture-material\n-----END PRIVATE KEY-----");
    expect(tail).toEqual(["«redacted 16 chars»", "-----END PRIVATE KEY-----"]);
  });

  it("keeps the last two lines as printed: no escape codes, a progress bar at its newest state, capped", () => {
    expect(outputTail("\x1b[32mok\x1b[0m one\nfetching 10%\rfetching 55%\rfetching 90%\n\n")).toEqual(["ok one", "fetching 90%"]);
    const [line] = outputTail("x".repeat(500));
    expect(line!.length).toBeLessThanOrEqual(160);
  });

  it("keeps an environment variable's name and never its value, whatever its shape", () => {
    expect(outputTail("PGHOST=db.internal\nexport STRIPE_RESTRICTED=hunter2\n")).toEqual(["PGHOST=…", "export STRIPE_RESTRICTED=…"]);
    expect(outputTail("declare -x HOME=\"/Users/ada\"\n✓ 3 tests passed (x=1)\n")).toEqual(["declare -x HOME=…", "✓ 3 tests passed (x=1)"]);
  });
});
