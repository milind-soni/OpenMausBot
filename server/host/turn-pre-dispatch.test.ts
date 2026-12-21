import { describe, expect, it, vi } from "vitest";

import { appServersInScope, markSharedCheckpoints, prepareCheckpointAndBrowser, prepareTurnMounts } from "./turn-pre-dispatch.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("pre-dispatch mounts", () => {
  it("marks a sibling turn on the same folder shared whether or not this turn's snapshot settled", () => {
    const sibling = { cwd: "/work", shared: false };
    const elsewhere = { cwd: "/other", shared: false };
    expect(markSharedCheckpoints([sibling, elsewhere], "/work")).toBe(1);
    expect(sibling.shared).toBe(true);
    expect(elsewhere.shared).toBe(false);
    expect(markSharedCheckpoints([sibling, elsewhere], "/free")).toBe(0);
  });

  it("starts connected apps and custom MCP sign-in together", async () => {
    const apps = deferred<string>();
    const customMcp = deferred<string>();
    const started: string[] = [];
    const preparing = prepareTurnMounts(
      () => { started.push("apps"); return apps.promise; },
      () => { started.push("mcp"); return customMcp.promise; },
    );
    expect(started).toEqual(["apps", "mcp"]);
    customMcp.resolve("signed in");
    apps.resolve("mounted");
    await expect(preparing).resolves.toEqual({ apps: "mounted", customMcp: "signed in" });
  });

  it("lets both mounts settle before propagating either failure", async () => {
    const apps = deferred<string>();
    const customMcp = deferred<string>();
    let settled = false;
    const preparing = prepareTurnMounts(() => apps.promise, () => customMcp.promise);
    const observed = preparing.then(() => { settled = true; }, (error) => { settled = true; throw error; });
    apps.reject(new Error("apps failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    customMcp.resolve("signed in");
    await expect(observed).rejects.toThrow("apps failed");
  });

  it("starts the browser while the checkpoint is settling and checks the claim after both", async () => {
    const checkpoint = deferred<string>();
    const browser = deferred<string>();
    const started: string[] = [];
    const preparing = prepareCheckpointAndBrowser({
      checkpoint: () => { started.push("checkpoint"); return checkpoint.promise; },
      browser: () => { started.push("browser"); return browser.promise; },
      claimIsCurrent: () => true,
      releaseCheckpoint: vi.fn(),
    });
    expect(started).toEqual(["checkpoint", "browser"]);
    browser.resolve("ready");
    checkpoint.resolve("before");
    await expect(preparing).resolves.toEqual({ before: "before", browser: "ready" });
  });

  it("releases a completed checkpoint when the turn was cancelled while either side was pending", async () => {
    const checkpoint = deferred<string>();
    const browser = deferred<string>();
    const releaseCheckpoint = vi.fn();
    let current = true;
    const preparing = prepareCheckpointAndBrowser({
      checkpoint: () => checkpoint.promise,
      browser: () => browser.promise,
      claimIsCurrent: () => current,
      releaseCheckpoint,
    });
    current = false;
    checkpoint.resolve("before");
    browser.resolve("ready");
    await expect(preparing).resolves.toBeNull();
    expect(releaseCheckpoint).toHaveBeenCalledTimes(1);
  });

  it("reads what the checkpoint overlaps the moment it settles, while the browser is still preparing", async () => {
    const checkpoint = deferred<string>();
    const browser = deferred<string>();
    const seen: string[] = [];
    const preparing = prepareCheckpointAndBrowser({
      checkpoint: () => checkpoint.promise,
      browser: () => browser.promise,
      checkpointSettled: () => seen.push("settled"),
      claimIsCurrent: () => true,
      releaseCheckpoint: vi.fn(),
    });
    checkpoint.resolve("before");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seen).toEqual(["settled"]);
    browser.resolve("ready");
    await expect(preparing).resolves.toEqual({ before: "before", browser: "ready" });
  });

  it("reads nothing when the turn was cancelled before its checkpoint settled", async () => {
    const checkpoint = deferred<string>();
    const browser = deferred<string>();
    const seen: string[] = [];
    let current = true;
    const preparing = prepareCheckpointAndBrowser({
      checkpoint: () => checkpoint.promise,
      browser: () => browser.promise,
      checkpointSettled: () => seen.push("settled"),
      claimIsCurrent: () => current,
      releaseCheckpoint: vi.fn(),
    });
    current = false;
    checkpoint.resolve("before");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
    browser.resolve("ready");
    await expect(preparing).resolves.toBeNull();
  });

  it("waits for the checkpoint and releases it when browser preparation fails", async () => {
    const checkpoint = deferred<string>();
    const browser = deferred<string>();
    const releaseCheckpoint = vi.fn();
    const preparing = prepareCheckpointAndBrowser({
      checkpoint: () => checkpoint.promise,
      browser: () => browser.promise,
      claimIsCurrent: () => true,
      releaseCheckpoint,
    });
    browser.reject(new Error("browser failed"));
    checkpoint.resolve("before");
    await expect(preparing).rejects.toThrow("browser failed");
    expect(releaseCheckpoint).toHaveBeenCalledTimes(1);
  });
});

describe("connected-app servers under the turn's tool selection", () => {
  const mounted = { composio: { command: "bridge" }, composioOwn: { command: "own" } };

  it("counts a mounted server the selection leaves alone", () => {
    expect(appServersInScope(undefined, mounted)).toBe(true);
    expect(appServersInScope({ allow: ["mcp:composio:GMAIL_SEND_EMAIL"] }, { composio: mounted.composio })).toBe(true);
    expect(appServersInScope({ deny: ["mcp:composio:*"] }, { composioOwn: mounted.composioOwn })).toBe(true);
  });

  it("counts nothing when the selection refuses every mounted server, or none was mounted", () => {
    expect(appServersInScope({ deny: ["mcp:composio:*", "mcp:own_apps:*"] }, mounted)).toBe(false);
    expect(appServersInScope({ allow: ["mcp:agents:*"] }, mounted)).toBe(false);
    expect(appServersInScope(undefined, {})).toBe(false);
  });
});
