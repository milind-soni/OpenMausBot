import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveFiles } from "./live.ts";

function mountLiveScript(initialHtml = "<!doctype html><h1>Bake sale</h1>", startHidden = false) {
  const [index] = liveFiles([{ path: "index.html", data: Buffer.from(initialHtml) }]);
  const html = index!.data.toString("utf8");
  const version = /<meta name="omb-live" content="([0-9a-f]+)">/.exec(html)?.[1];
  const script = /<script>([\s\S]+)<\/script>/.exec(html)?.[1];
  if (!version || !script) throw new Error("liveFiles did not inject meta + script");

  const listeners = new Map<string, Set<() => void>>();
  let hidden = startHidden;
  const reload = vi.fn();
  const fetch = vi.fn(async () => ({ text: async () => `<meta name="omb-live" content="${version}">` }));

  const context = vm.createContext({
    Date,
    Math,
    setTimeout,
    clearTimeout,
    fetch,
    location: { href: "https://pages.example/bake", reload },
    document: {
      get hidden() { return hidden; },
      addEventListener(event: string, fn: () => void) {
        let set = listeners.get(event);
        if (!set) { set = new Set(); listeners.set(event, set); }
        set.add(fn);
      },
    },
  });
  vm.runInContext(script, context);

  return {
    html,
    version,
    fetch,
    reload,
    setHidden(next: boolean) {
      hidden = next;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
    },
  };
}

describe("liveFiles reload script", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls every 30s while visible and reloads when the version changes", async () => {
    vi.useFakeTimers();
    const page = mountLiveScript();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(page.fetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(page.reload).not.toHaveBeenCalled();

    page.fetch.mockResolvedValueOnce({ text: async () => '<meta name="omb-live" content="deadbeef00000001">' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.fetch).toHaveBeenCalledTimes(2);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("stops polling completely while hidden and checks promptly when returning after 30s", async () => {
    vi.useFakeTimers();
    const page = mountLiveScript();

    // Hide the tab before the first 30s check.
    await vi.advanceTimersByTimeAsync(5_000);
    page.setHidden(true);

    // Zero fetches while hidden for 10 minutes.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(page.fetch).not.toHaveBeenCalled();

    // Returning after >= 30s triggers an immediate check.
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.fetch).toHaveBeenCalledTimes(1);

    // Rapid hide/show within < 30s does not burst extra fetches.
    await vi.advanceTimersByTimeAsync(10_000);
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(5_000);
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.fetch).toHaveBeenCalledTimes(1);

    // Remaining 15s of the 30s window fires the next check on schedule.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(page.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not poll while opened in a background tab and never overlaps slow fetches", async () => {
    vi.useFakeTimers();
    const page = mountLiveScript(undefined, true);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(page.fetch).not.toHaveBeenCalled();

    let resolveFetch!: (value: { text: () => Promise<string> }) => void;
    page.fetch.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));

    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.fetch).toHaveBeenCalledTimes(1);

    // Even if the fetch takes 90s and visibility toggles, no second overlapping fetch starts.
    await vi.advanceTimersByTimeAsync(45_000);
    page.setHidden(true);
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(page.fetch).toHaveBeenCalledTimes(1);

    // Once the slow fetch completes, the next check waits a full 30s rather than firing immediately.
    resolveFetch({ text: async () => `<meta name="omb-live" content="${page.version}">` });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(page.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.fetch).toHaveBeenCalledTimes(2);
  });
});
