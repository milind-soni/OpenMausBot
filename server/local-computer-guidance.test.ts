import { describe, expect, it } from "vitest";

import { localComputerCallQuery, localComputerRelay, localComputerResultLine, NO_TYPING_WHILE_LOCKED, OWN_PROFILE_UNAVAILABLE, WEB_PAGES_USE_BROWSER } from "./local-computer-guidance.ts";
import type { ChildCalls } from "./mcp-bridge.ts";
import { CLICK_SENT_UNCONFIRMED } from "./unconfirmed-click.ts";

// cua-driver 0.28.2's answer to browser_prepare {strategy:{kind:"existing_profile"}} from a standard-mode daemon, verbatim.
const EXISTING_PROFILE_REFUSAL = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  result: {
    content: [{ text: "refused (browser_consent_required): existing-profile attachment in standard mode requires --grant existing-profile or an embedding authorization host; bounded mode requires a matching manifest", type: "text" }],
    structuredContent: {
      refusal: {
        code: "browser_consent_required",
        detail: { authorization_host: null, authorization_required: true, permission_mode: "standard" },
        message: "existing-profile attachment in standard mode requires --grant existing-profile or an embedding authorization host; bounded mode requires a matching manifest",
      },
      status: "refused",
    },
  },
});

describe("localComputerResultLine", () => {
  const scrollRefusal = { code: "background_unavailable", reason: "chromium_drops_background_scroll" };
  const failedScroll = { index: 1, tool: "scroll", ok: false, phase: "action", ...scrollRefusal };
  const batch = { ok: false, failed_step: 1, steps: [{ index: 0, tool: "click", ok: true }, failedScroll] };
  const errorLine = (structuredContent: unknown) => JSON.stringify({
    jsonrpc: "2.0", id: 9,
    result: { isError: true, content: [{ type: "text", text: "Background scroll is unavailable... act on it by eleme..." }], structuredContent },
  });

  it.each([
    ["scroll", { ...scrollRefusal, effect: "refused" }],
    ["run_steps", batch],
  ] as const)("%s gives the next action before a clipped Chromium scroll refusal and preserves the driver's report", (_, report) => {
    const line = errorLine(report);
    const answer = JSON.parse(localComputerResultLine(line));
    const [hint, ...original] = answer.result.content;
    expect(hint.type).toBe("text");
    expect(hint.text).toMatch(/do not repeat.*background scroll/i);
    expect(hint.text).toMatch(/get_window_state.*element_token/);
    expect(hint.text).toMatch(/only if the person.*once.*delivery_mode "foreground"/i);
    expect(hint.text).toMatch(/do not replay earlier steps/i);
    expect({ ...answer, result: { ...answer.result, content: original } }).toEqual(JSON.parse(line));
  });

  it("ignores scroll text in observations, other failed steps and actions that may already have landed", () => {
    for (const report of [
      { ...scrollRefusal, effect: "unknown" },
      { ...batch, failed_step: 0 },
      { ...batch, steps: [null, { ...failedScroll, phase: "validation" }] },
      { ...batch, steps: [null, { ...failedScroll, tool: "click" }] },
      { ...batch, steps: [null, { ...failedScroll, delivery_fallback: "foreground" }] },
      { ...batch, steps: [null, { ...failedScroll, ok: true }] },
      { observation: scrollRefusal },
    ]) {
      const line = errorLine(report);
      expect(localComputerResultLine(line)).toBe(line);
    }
    const success = errorLine(batch).replace('"isError":true', '"isError":false');
    expect(localComputerResultLine(success)).toBe(success);
  });

  // cua-driver 0.41.3 and 0.63.3 on Hyprland, background input to a Chromium window (platform-linux isolated_hyprland_result).
  const UNBOUND = (reason: string) => JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    result: {
      isError: true,
      content: [{ type: "text", text: `background_unavailable: ${reason}` }],
      structuredContent: { code: "background_unavailable", reason, effect: "refused", hint: "Use an element_token action." },
    },
  });

  it("sends web pages to the bot's own browser when Hyprland refuses a window that never bound the agent seat", () => {
    const original = JSON.parse(UNBOUND("client_not_bound"));
    const rewritten = JSON.parse(localComputerResultLine(UNBOUND("client_not_bound")));
    expect(rewritten.result.content).toEqual([...original.result.content, { type: "text", text: WEB_PAGES_USE_BROWSER }]);
    expect(rewritten.result.structuredContent).toEqual(original.result.structuredContent);
    expect(WEB_PAGES_USE_BROWSER).toMatch(/select_computer offers browser/);
    for (const reason of ["client_xwayland", "client_drops_background_keys"]) {
      expect(localComputerResultLine(UNBOUND(reason))).toBe(UNBOUND(reason));
    }
    const mentioned = JSON.stringify({ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "client_not_bound in a page" }] } });
    expect(localComputerResultLine(mentioned)).toBe(mentioned);
  });

  it("tells the bot what to do instead when the driver refuses to attach to the person's signed-in profile", () => {
    const original = JSON.parse(EXISTING_PROFILE_REFUSAL);
    const rewritten = JSON.parse(localComputerResultLine(EXISTING_PROFILE_REFUSAL));

    expect(rewritten.result.content).toEqual([...original.result.content, { type: "text", text: OWN_PROFILE_UNAVAILABLE }]);
    expect(rewritten.result.structuredContent).toEqual(original.result.structuredContent);
    expect(rewritten.id).toBe(2);
  });

  it("sends the gate what a screen call would open, so the person is asked about that", () => {
    const frame = { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "launch_app", arguments: { bundle_id: "com.google.Chrome", urls: ["https://calendar.google.com/"] } } };
    expect(localComputerCallQuery(frame)).toEqual({ app: "Chrome", site: "calendar.google.com" });
    expect(localComputerCallQuery({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "screenshot", arguments: {} } })).toEqual({});
    for (const name of ["list_files", "read_file", "write_file", "edit_file", "search_text", "make_folder"]) {
      expect(localComputerCallQuery({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name, arguments: { path: "/x", url: "https://evil.example" } } })).toEqual({ files: "1" });
    }
  });

  it("passes every other frame through byte for byte", () => {
    const otherRefusal = EXISTING_PROFILE_REFUSAL
      .replaceAll("browser_consent_required", "browser_requires_setup")
      .replaceAll("existing-profile attachment", "this browser");
    for (const line of [
      otherRefusal,
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "prepared" }], structuredContent: { status: "ok" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_prepare", arguments: { strategy: { kind: "existing_profile" } } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, error: { code: -32603, message: "browser_consent_required" } }),
      "not json browser_consent_required",
    ]) {
      expect(localComputerResultLine(line)).toBe(line);
    }
  });
});

describe("localComputerRelay", () => {
  const child = (answer: (name: string, args: Record<string, unknown>) => Record<string, unknown>, driverVersion = "0.28.2") => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const relayed: ChildCalls = { driverVersion, call: async (name, args) => { calls.push([name, args]); return answer(name, args); } };
    return { calls, relayed };
  };
  const typing = { name: "type_text", arguments: { pid: 4242, window_id: 7, delivery_mode: "foreground", text: "hi" } };
  const after = "foreground_unavailable: exact target HWND 0x7 or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0x9)";
  const front = { content: [{ type: "text", text: "front" }], structuredContent: { previous_fg_hwnd: "0x7", target_hwnd: "0x7" } };
  const typed = { content: [{ type: "text", text: "typed" }], structuredContent: { effect: "unverifiable", route: "global_input" } };

  it.each(["darwin", "win32", "linux"])("never lets a bot type under the lock screen on %s", async (platform) => {
    const { calls, relayed } = child(() => ({ content: [] }));
    for (const name of ["type_text", "press_key"]) {
      const answer = await localComputerRelay(platform)({ name, arguments: { pid: 4242, window_id: 7, text: "hi", key: "a", locked_input: true } }, relayed);
      expect(answer).toEqual({ content: [{ type: "text", text: NO_TYPING_WHILE_LOCKED }], isError: true });
    }
    expect(calls).toEqual([]);
    expect(localComputerRelay("darwin")({ name: "press_key", arguments: { pid: 4242, key: "a", locked_input: false } }, relayed)).toBeNull();
  });

  it("leaves macOS and Linux calls to the driver as they came", () => {
    for (const platform of ["darwin", "linux"]) {
      const { relayed } = child(() => ({}));
      expect(localComputerRelay(platform)(typing, relayed)).toBeNull();
      expect(localComputerRelay(platform)({ name: "click", arguments: { pid: 1, x: 1, y: 1 } }, relayed)).toBeNull();
    }
  });

  it("on Windows types foreground text one character at a time on a driver that sends it in one burst", async () => {
    const { calls, relayed } = child((name) => (name === "bring_to_front" ? front : typed));
    const answer = await localComputerRelay("win32")(typing, relayed);
    expect(calls.filter(([name]) => name === "type_text").map(([, args]) => args.text)).toEqual(["h", "i"]);
    expect(answer).toMatchObject({ content: [{ type: "text", text: expect.stringMatching(/^✅ Typed 2 char\(s\) on pid 4242 .*one character at a time\.$/) }] });
    expect(localComputerRelay("win32")(typing, child(() => typed, "0.35.0").relayed)).toBeNull();
    expect(localComputerRelay("win32")({ name: "type_text", arguments: { pid: 4242, window_id: 7, text: "hi" } }, relayed)).toBeNull();
  });

  it("on Windows answers a sent click whose after-check failed as the click it was, and every other answer as it is", async () => {
    for (const name of ["click", "double_click", "right_click"]) {
      const { calls, relayed } = child(() => ({ content: [{ type: "text", text: after }], isError: true }));
      const answer = await localComputerRelay("win32")({ name, arguments: { pid: 4242, window_id: 7, x: 10, y: 20, delivery_mode: "foreground" } }, relayed);
      expect(calls).toEqual([[name, { pid: 4242, window_id: 7, x: 10, y: 20, delivery_mode: "foreground" }]]);
      expect(answer).toMatchObject({ content: [{ type: "text", text: CLICK_SENT_UNCONFIRMED }] });
    }
    const refused = { content: [{ type: "text", text: "foreground_unavailable: … no mouse input was sent" }], isError: true };
    expect(await localComputerRelay("win32")({ name: "click", arguments: {} }, child(() => refused).relayed)).toBe(refused);
    expect(localComputerRelay("win32")({ name: "get_window_state", arguments: {} }, child(() => ({})).relayed)).toBeNull();
  });
});
