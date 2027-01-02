import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SecretHolds } from "./browser-secret-hold.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const at = (url: string) => async () => url;

describe("a secret held on a page", () => {
  it("follows the document the secret was typed into, not the address: a same-document URL change keeps refusing", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, document: "L1" });
    // The page calls history.pushState("/step-2"): same document, still with the filled password in its form.
    expect(await holds.refuses("s", at("https://example.com/step-2"), "T1", () => "L1")).toBe(true);
    // A new document (a real navigation) replaced it: the filled fields are gone, so eval may run again.
    expect(await holds.refuses("s", at("https://example.com/elsewhere"), "T1", () => "L2")).toBe(false);
  });

  it("keeps refusing while the document cannot be identified, and ends a hold that clears only when the clear runs", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, document: "L1" });
    expect(await holds.refuses("s", at("https://example.com/login#again"), "T1", () => null)).toBe(true);
    const other = new SecretHolds(async () => true);
    other.hold("s", { url: "https://example.com/login", ms: 60_000, document: "L1", clear: async () => undefined });
    expect(await other.refuses("s", at("https://example.com/next"), "T1", () => "L2")).toBe(false);
  });

  it("refuses page scripts on that page until the hold ends, and lets them run once the page moved", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login#step", ms: 60_000 });
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(true);
    expect(await holds.refuses("other", at("https://example.com/login"))).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect(await holds.refuses("s", at("https://example.com/login#other"))).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(false);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000 });
    expect(await holds.refuses("s", at("https://example.com/dashboard"))).toBe(false);
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(false);
  });

  it("belongs to the tab it was typed in: a page in another tab neither meets the hold nor ends it", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, tab: "T1" });
    expect(await holds.refuses("s", at("https://example.com/other"), "T2")).toBe(false);
    expect(await holds.refuses("s", at("https://example.com/login"), "T2")).toBe(false);
    expect(await holds.refuses("s", at("https://example.com/login"), "T1")).toBe(true);
    expect(await holds.refuses("s", at("https://example.com/next"), "T1")).toBe(false);
    expect(await holds.refuses("s", at("https://example.com/login"), "T1")).toBe(false);
  });

  it("keeps each tab protected until its own clear succeeds", async () => {
    const holds = new SecretHolds(async (_, clear) => { await clear(); return true; });
    const first = vi.fn(async () => {});
    const url = "https://example.com/login";
    holds.hold("s", { url, tab: "T1", ms: 100, clear: first });
    holds.hold("s", { url, tab: "T2", ms: 50, clear: async () => {} });
    await vi.advanceTimersByTimeAsync(50);
    expect(await holds.refuses("s", at(url), "T2")).toBe(false);
    expect(await holds.refuses("s", at(url), "T1")).toBe(true);
    await expect(holds.roomFrame("s", async () => "image")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(50);
    expect(first).toHaveBeenCalledOnce();
    expect(await holds.roomFrame("s", async () => "image")).toBe("image");
  });

  it("releases only the closed tab and cancels its pending clear", async () => {
    const run = vi.fn(async () => true);
    const holds = new SecretHolds(run);
    const url = "https://example.com/login";
    for (const tab of ["a", "b"]) holds.hold("s", { url, tab, ms: 100, clear: async () => {} });
    holds.drop("s", "a");
    expect(await holds.refuses("s", at(url), "a")).toBe(false);
    expect(await holds.refuses("s", at(url), "b")).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledOnce();
  });

  it("counts a page whose address cannot be read as the held one", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000 });
    expect(await holds.refuses("s", at(""))).toBe(true);
  });

  it("protects the embedding tab across URL changes until its iframe is cleared", async () => {
    const holds = new SecretHolds(async (_session, clear) => { await clear(); return true; });
    const clear = vi.fn(async () => undefined);
    holds.hold("s", { tab: "T1", url: "https://example.com/login", ms: 60_000, wholeTab: true, clear });
    expect(await holds.refuses("s", at("https://example.com/next"), "T1")).toBe(true);
    expect(await holds.refuses("s", at("https://example.com/next"), "T2")).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clear).toHaveBeenCalledOnce();
    expect(await holds.refuses("s", at("https://example.com/next"), "T1")).toBe(false);
  });

  it("retries an embedded clear after the browser is busy and releases the hold only when it runs", async () => {
    const clear = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("frame not ready")).mockResolvedValue(undefined);
    let ready = false;
    const holds = new SecretHolds(async (_session, run) => { if (!ready) return false; await run(); return true; });
    holds.hold("s", { tab: "T1", url: "https://example.com/login", ms: 60_000, wholeTab: true, clear });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(clear).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clear).toHaveBeenCalledOnce();
    expect(await holds.refuses("s", at("https://elsewhere.test/"), "T1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(await holds.refuses("s", at("https://elsewhere.test/"), "T1")).toBe(false);
  });

  it("stops retrying an embedded clear after half a minute and then holds only the page it was filled on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runClear = vi.fn(async () => false);
    const holds = new SecretHolds(runClear);
    holds.hold("s", { tab: "T1", url: "https://example.com/login", ms: 60_000, wholeTab: true, clear: async () => undefined });
    await vi.advanceTimersByTimeAsync(60_000 + 30_000);
    expect(runClear).toHaveBeenCalledTimes(31);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runClear).toHaveBeenCalledTimes(31);
    expect(warn).toHaveBeenCalledOnce();
    expect(await holds.refuses("s", at("https://example.com/login"), "T1")).toBe(true);
    expect(await holds.refuses("s", at("https://example.com/next"), "T1")).toBe(false);
    warn.mockRestore();
  });

  it("retries a clear on the page itself while the browser is busy, then keeps the hold and its room refusal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runClear = vi.fn(async () => false);
    const holds = new SecretHolds(runClear);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, clear: async () => undefined });
    await vi.advanceTimersByTimeAsync(60_000 + 30_000);
    expect(runClear).toHaveBeenCalledTimes(31);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runClear).toHaveBeenCalledTimes(31);
    expect(warn).toHaveBeenCalledOnce();
    await expect(holds.roomFrame("s", async () => "frame")).rejects.toThrow("A filled secret may still be on the page.");
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(true);
    warn.mockRestore();
  });

  it("releases a hold on the page itself once a retried clear runs", async () => {
    let ready = false;
    const clear = vi.fn(async () => undefined);
    const holds = new SecretHolds(async (_session, run) => { if (!ready) return false; await run(); return true; });
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, clear });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clear).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clear).toHaveBeenCalledOnce();
    await expect(holds.roomFrame("s", async () => "frame")).resolves.toBe("frame");
  });

  it("clears a form left for the bot when the hold ends, and keeps refusing until the clear has run", async () => {
    let ran = false;
    const runClear = vi.fn(async (_session: string, clear: () => Promise<void>) => { if (!ran) return false; await clear(); return true; });
    const clear = vi.fn(async () => undefined);
    const holds = new SecretHolds(runClear);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, clear });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runClear).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(true);
    expect(await holds.refuses("s", at("https://example.com/next"))).toBe(false);
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(true);
    ran = true;
    const second = vi.fn(async () => undefined);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, clear: second });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(false);
  });

  it("forgets a session's hold and its clear when the browser closes", async () => {
    const runClear = vi.fn(async () => true);
    const holds = new SecretHolds(runClear);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000, clear: async () => undefined });
    expect(holds.sessions()).toEqual(["s"]);
    holds.drop("s");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runClear).not.toHaveBeenCalled();
    expect(holds.sessions()).toEqual([]);
    expect(await holds.refuses("s", at("https://example.com/login"))).toBe(false);
  });
});

describe("room pictures and a secret", () => {
  it("lets room pictures through again once a hold without a clear has run out", async () => {
    const holds = new SecretHolds(async () => true);
    holds.hold("s", { url: "https://example.com/login", ms: 60_000 });
    await expect(holds.roomFrame("s", async () => "frame")).rejects.toThrow("A filled secret may still be on the page.");
    vi.advanceTimersByTime(60_000);
    await expect(holds.roomFrame("s", async () => "frame")).resolves.toBe("frame");
  });

  it("keeps refusing room pictures while a hold waits for its clear, past its time", async () => {
    let clear = false;
    const holds = new SecretHolds(async () => clear);
    holds.hold("s", { url: "https://example.com/login", ms: 1_000, clear: async () => {} });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(holds.roomFrame("s", async () => "frame")).rejects.toThrow("A filled secret may still be on the page.");
    clear = true;
  });

  it("drops a room picture taken while a secret was being typed, even when the typing left no hold", async () => {
    const holds = new SecretHolds(async () => true);
    let shoot!: (frame: string) => void;
    const frame = holds.roomFrame("s", () => new Promise<string>((resolve) => { shoot = resolve; }));
    await Promise.resolve();
    await holds.typing("s", async () => ({ ok: false }));
    shoot("frame");
    await expect(frame).rejects.toThrow("A filled secret may still be on the page.");
    let typed!: () => void;
    const typing = holds.typing("s", () => new Promise<void>((resolve) => { typed = resolve; }));
    await expect(holds.roomFrame("s", async () => "frame")).rejects.toThrow("A filled secret may still be on the page.");
    await expect(holds.roomFrame("other", async () => "frame")).resolves.toBe("frame");
    typed();
    await typing;
    await expect(holds.roomFrame("s", async () => "frame")).resolves.toBe("frame");
  });
});
