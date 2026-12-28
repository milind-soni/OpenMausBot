// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/state/api";
import { currentReactor, useReactor, useSpeakerViewer } from "./cloud-guest";
import { noteRefusedRequest, sessionCheck } from "./session-ended";
import { forgetSharedSession, SESSION_REUSE_MS } from "./session-reuse";
import { readSharedSessionState } from "./shared-session";

const person = (reactor: string) => ({ kind: "session", id: reactor, label: "", scopes: ["client"], expiresAt: 0, reactor, speaker: reactor });
const refused = { status: 401, body: { error: "signed out" } };
let session: { status: number; body: unknown };
let reads = 0;
let answerWrite: () => Promise<Response>;
let root: Root;

const signedInAs = (reactor: string) => { session = { status: 200, body: person(reactor) }; };
const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const Row = () => createElement("i", null, `${useReactor()}/${useSpeakerViewer()}`);
const show = (rows: number) => act(async () => root.render(Array.from({ length: rows }, (_, key) => createElement(Row, { key }))));
const shown = () => document.querySelector("i")?.textContent;
const readsDuring = async (work: () => Promise<unknown>) => { const before = reads; await work(); return reads - before; };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  signedInAs("p_ada");
  answerWrite = async () => new Response("{}");
  vi.stubGlobal("fetch", async (path: string) => {
    if (path !== "/api/auth/session") return answerWrite();
    reads += 1;
    return new Response(JSON.stringify(session.body), { status: session.status });
  });
  forgetSharedSession();
  document.body.innerHTML = "<main></main>";
  root = createRoot(document.querySelector("main")!);
  await show(1);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("how often the page asks who is signed in", () => {
  it("once per write, after it, though rows mount while it is under way", async () => {
    expect(await readsDuring(async () => {
      const sent = api("/api/bots/b1/messages", { method: "POST" });
      await show(5);
      await sent;
      await elapse(299);
    })).toBe(0);
    expect(await readsDuring(() => elapse(5_000))).toBe(1);
  });

  it("once for a slow write, within 300 ms of its end, and during writes that never pause", async () => {
    let finish!: (response: Response) => void;
    answerWrite = () => new Promise((resolve) => { finish = resolve; });
    const slow = api("/api/bots/b1", { method: "PATCH" });
    expect(await readsDuring(() => elapse(2_000))).toBe(0);
    signedInAs("p_new");
    finish(new Response("{}"));
    await slow;
    await elapse(300);
    expect(currentReactor()).toBe("p_new");

    answerWrite = async () => new Response("{}");
    signedInAs("p_later");
    for (let i = 0; i < 4; i += 1) { await api("/api/config", { method: "PUT" }); await elapse(100); }
    expect(currentReactor()).toBe("p_later");
  });

  it("again when a write starts during a read, whose late answer no longer counts", async () => {
    let finishOld!: (response: Response) => void;
    const live = fetch;
    vi.stubGlobal("fetch", () => new Promise((resolve) => { finishOld = resolve; }));
    await act(async () => forgetSharedSession());
    vi.stubGlobal("fetch", live);
    signedInAs("p_ben");
    answerWrite = () => new Promise(() => {});
    void api("/api/bots/b1", { method: "PATCH" });
    await act(async () => finishOld(new Response(JSON.stringify(person("p_old")))));
    expect(shown()).toBe("p_ada/p_ada");
    expect(await readsDuring(() => elapse(300)), "without waiting for a slow write").toBe(1);
    expect(shown()).toBe("p_ben/p_ben");
  });

  it("not for a row that mounts while the answer is recent, but again for one that mounts later", async () => {
    expect(await readsDuring(() => show(5))).toBe(0);
    await elapse(SESSION_REUSE_MS);
    signedInAs("p_new");
    expect(await readsDuring(() => show(6))).toBe(1);
    expect(shown()).toBe("p_new/p_new");
  });

  it("again once the server's answer is old, though a row reused it since", async () => {
    await elapse(SESSION_REUSE_MS);
    await readSharedSessionState();
    await elapse(SESSION_REUSE_MS - 100);
    expect(await readsDuring(() => show(2))).toBe(0);
    await elapse(200);
    expect(await readsDuring(() => show(3))).toBe(1);
  });

  it("when a listener comes back after a change nobody heard", async () => {
    await show(0);
    signedInAs("p_ben");
    forgetSharedSession();
    expect(await readsDuring(() => show(1))).toBe(1);
    expect(shown()).toBe("p_ben/p_ben");
  });

  it("when a listener comes back at once after a change nothing here announced", async () => {
    await readSharedSessionState();
    await show(0);
    signedInAs("p_ben");
    expect(await readsDuring(() => show(1))).toBe(1);
    expect(shown()).toBe("p_ben/p_ben");
  });

  it("and never goes back to an answer asked for before every listener left", async () => {
    let finishOld!: (response: Response) => void;
    const live = fetch;
    vi.stubGlobal("fetch", () => new Promise((resolve) => { finishOld = resolve; }));
    await act(async () => forgetSharedSession());
    await show(0);
    vi.stubGlobal("fetch", live);
    signedInAs("p_ben");
    await show(1);
    await elapse(SESSION_REUSE_MS - 100);
    await act(async () => finishOld(new Response(JSON.stringify(person("p_ada")))));
    await elapse(200);
    await show(2);
    expect(shown()).toBe("p_ben/p_ben");
  });

  it("when a listener comes back while a read from before the change is still under way", async () => {
    let finishOld!: (response: Response) => void;
    const live = fetch;
    vi.stubGlobal("fetch", () => new Promise((resolve) => { finishOld = resolve; }));
    await act(async () => forgetSharedSession());
    await show(0);
    vi.stubGlobal("fetch", live);
    signedInAs("p_ben");
    forgetSharedSession();
    await show(1);
    await act(async () => finishOld(new Response(JSON.stringify(person("p_ada")))));
    expect(shown()).toBe("p_ben/p_ben");
  });
});

describe("a change of who is signed in shows without the wait after a write", () => {
  it("signing out", async () => {
    session = refused;
    await act(async () => { await api("/api/auth/logout", { method: "POST" }); });
    expect(shown()).toBe("user/null");
  });

  it("switching account, also while a write's read is waiting", async () => {
    await api("/api/bots/b1/messages", { method: "POST" });
    signedInAs("p_ben");
    await act(async () => forgetSharedSession());
    expect(shown()).toBe("p_ben/p_ben");
    expect(await readsDuring(() => elapse(1_000)), "that read covers the write too").toBe(0);
  });

  it("a refused request, whose own check never takes a kept answer", async () => {
    await readSharedSessionState();
    session = refused;
    expect(await readsDuring(() => act(async () => { noteRefusedRequest(); await sessionCheck(); }))).toBe(2);
    expect(shown()).toBe("user/null");
  });

  it("a lost connection asks at once and keeps who it was", async () => {
    session = { status: 502, body: {} };
    expect(await readsDuring(() => act(async () => forgetSharedSession()))).toBe(1);
    expect(shown()).toBe("p_ada/p_ada");
  });
});
