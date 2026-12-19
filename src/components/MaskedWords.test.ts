// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MaskedEntry, MaskedListing } from "../../shared/vault";

type Answer = () => Promise<unknown>;
const fixture = vi.hoisted(() => ({ api: vi.fn(), routes: new Map<string, Answer>() }));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), api: fixture.api }));
const { MaskedWords } = await import("./MaskedWords");
const { ApiError } = await import("@/state/api");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const BOTS = [{ id: "pepper", name: "Pepper" }, { id: "quill", name: "Quill" }];
const SECRET: MaskedEntry = { id: "s1", source: "vault-secret", name: "Dummy API key", bots: "all", length: 12, removable: true };
const WORD: MaskedEntry = { id: "word:w1", source: "custom", name: "Example word", bots: ["pepper"], length: 16, removable: true };
const LOCKED: MaskedEntry = { id: "totp:l1", source: "totp", name: "example.com", bots: "all", length: 32, removable: false };
const LISTING: MaskedListing = { entries: [SECRET, WORD, LOCKED], scrubbers: [{ source: "email", count: 3 }, { source: "telegram", count: 1 }] };
/** Built at run time, so no test value reads like a real secret. */
const dummyValue = () => ["dummy", "word", "1234"].join("-");

const answer = (value: unknown): Answer => async () => value;
const refuse = (error: Error): Answer => async () => { throw error; };
function serve(route: string, reply: Answer) { fixture.routes.set(route, reply); }
const sent = (route: string) => fixture.api.mock.calls.filter(([path, init]) => `${init?.method ?? "GET"} ${path}` === route);

beforeEach(() => {
  fixture.routes.clear();
  fixture.api.mockReset();
  fixture.api.mockImplementation((path: string, init?: { method?: string }) => {
    const reply = fixture.routes.get(`${init?.method ?? "GET"} ${path}`);
    return reply ? reply() : Promise.reject(new Error(`no fake for ${init?.method ?? "GET"} ${path}`));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

/** Lets every settled fake answer reach the screen, without waiting on a clock. */
async function settle() { await act(async () => { for (let step = 0; step < 20; step++) await Promise.resolve(); }); }
async function render() {
  await act(async () => root.render(createElement(MaskedWords, { bots: BOTS })));
  await settle();
}
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === label);
async function click(label: string) {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}`);
  await act(async () => target.click());
  await settle();
}
async function type(name: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!input || !setter) throw new Error(`no input ${name}`);
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function submit() {
  await act(async () => { host.querySelector<HTMLFormElement>("[data-masked-form]")?.requestSubmit(); });
  await settle();
}
const row = (source: string) => host.querySelector(`[data-masked-row="${source}"]`);
const attributeValues = () => [...host.querySelectorAll("*")].flatMap((element) => [...element.attributes].map((attribute) => attribute.value));

async function revealSecret() {
  serve("GET /api/vault/masked", answer(LISTING));
  serve("POST /api/vault/masked/s1/reveal", answer({ value: dummyValue() }));
  await render();
  await click("Reveal Dummy API key");
}

describe("Settings → Vault → Masked words", () => {
  it("lists each masked value by name, source, bots and length, never by its value or a raw source name", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    serve("POST /api/vault/masked/s1/reveal", answer({ value: dummyValue() }));
    await render();
    expect(row("vault-secret")?.textContent).toContain("Dummy API key");
    expect(row("vault-secret")?.textContent).toContain("Vault secret · All bots · 12 characters");
    expect(row("custom")?.textContent).toContain("Your word · Pepper · 16 characters");
    expect(host.textContent).not.toMatch(/vault-secret|totp|custom/);
    expect(sent("POST /api/vault/masked/s1/reveal")).toHaveLength(0);
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("reveals a value only when asked, in the row's text and never in an attribute, and Hide takes it away", async () => {
    await revealSecret();
    expect(sent("POST /api/vault/masked/s1/reveal")).toHaveLength(1);
    expect(row("vault-secret")?.querySelector("[data-masked-value]")?.textContent).toBe(dummyValue());
    expect(attributeValues().some((value) => value.includes(dummyValue()))).toBe(false);
    await click("Hide Dummy API key");
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("hides a revealed value after 30 seconds", async () => {
    vi.useFakeTimers();
    await revealSecret();
    await act(async () => { vi.advanceTimersByTime(29_999); });
    expect(host.innerHTML).toContain(dummyValue());
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("hides a revealed value when the window loses focus", async () => {
    await revealSecret();
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("hides a revealed value when the page is hidden", async () => {
    await revealSecret();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("drops a reveal that answers after the window lost focus", async () => {
    let release: (value: unknown) => void = () => {};
    serve("GET /api/vault/masked", answer(LISTING));
    serve("POST /api/vault/masked/s1/reveal", () => new Promise((resolve) => { release = resolve; }));
    await render();
    await click("Reveal Dummy API key");
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    release({ value: dummyValue() });
    await settle();
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("leaves no value and no hide timer behind once it is gone", async () => {
    vi.useFakeTimers();
    await revealSecret();
    act(() => root.unmount());
    expect(host.innerHTML).not.toContain(dummyValue());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(host);
  });

  it("keeps a locked value masked: it says why, with no Reveal and no Remove", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    await render();
    expect(row("totp")?.textContent).toContain("Kept masked for your safety");
    expect(row("totp")?.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows each other sign-in's scrubber by name and count only, and skips one it does not know", async () => {
    serve("GET /api/vault/masked", answer({ ...LISTING, scrubbers: [...LISTING.scrubbers, { source: "future-source", count: 2 }] }));
    await render();
    const scrubbers = [...host.querySelectorAll("[data-masked-scrubber]")];
    expect(scrubbers.map((one) => one.textContent)).toEqual(["Email accounts3 values masked", "Telegram1 value masked"]);
    expect(scrubbers.flatMap((one) => [...one.querySelectorAll("button")])).toHaveLength(0);
  });

  it("adds a word for the bots chosen, drops what was typed, and lists it", async () => {
    const added: MaskedEntry = { ...WORD, id: "w2", name: "Dummy label" };
    serve("GET /api/vault/masked", answer({ entries: [LOCKED], scrubbers: [] }));
    serve("POST /api/vault/masked/words", answer({ word: added }));
    await render();
    await click("Add a word");
    await type("maskedWord", dummyValue());
    await type("maskedLabel", "Dummy label");
    serve("GET /api/vault/masked", answer({ entries: [LOCKED, added], scrubbers: [] }));
    await submit();
    expect(sent("POST /api/vault/masked/words")[0]?.[1]).toEqual({ method: "POST", body: JSON.stringify({ value: dummyValue(), bots: "all", label: "Dummy label" }) });
    expect(sent("GET /api/vault/masked")).toHaveLength(2);
    expect(row("custom")?.textContent).toContain("Dummy label");
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("removes a word of the person's own in two steps, by its encoded id, and refreshes the list", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    serve("DELETE /api/vault/masked/words/word%3Aw1", answer({ ok: true }));
    await render();
    await click("Remove Example word");
    expect(sent("DELETE /api/vault/masked/words/word%3Aw1")).toHaveLength(0);
    serve("GET /api/vault/masked", answer({ ...LISTING, entries: [SECRET, LOCKED] }));
    await click("Remove for good");
    expect(sent("DELETE /api/vault/masked/words/word%3Aw1")).toHaveLength(1);
    expect(row("custom")).toBeNull();
  });

  it("stops masking a Vault secret in two steps with PATCH masked:false, saying the secret stays", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    serve("PATCH /api/vault/secrets/s1", answer({ secret: { id: "s1" } }));
    await render();
    await click("Stop masking Dummy API key");
    expect(row("vault-secret")?.textContent).toContain("The secret stays in your Vault. It just won't be hidden in chat any more.");
    await click("Stop masking in chat");
    expect(sent("PATCH /api/vault/secrets/s1")[0]?.[1]).toEqual({ method: "PATCH", body: JSON.stringify({ masked: false }) });
  });

  it("goes back from the confirm step with Cancel, sending nothing", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    await render();
    await click("Stop masking Dummy API key");
    expect(button("Stop masking in chat")).toBeDefined();
    await click("Cancel");
    expect(button("Stop masking Dummy API key")).toBeDefined();
    expect(button("Cancel")).toBeUndefined();
    expect(sent("PATCH /api/vault/secrets/s1")).toHaveLength(0);
  });

  it("asks for at least 4 characters and sends nothing shorter", async () => {
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    await render();
    await click("Add a word");
    await type("maskedWord", "abc");
    await submit();
    expect(host.querySelector("[data-masked-form] [role=alert]")?.textContent).toBe("Enter at least 4 characters.");
    expect(sent("POST /api/vault/masked/words")).toHaveLength(0);
  });

  it("says why a word was refused, with the typed word already dropped", async () => {
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    serve("POST /api/vault/masked/words", refuse(new ApiError("That word is already masked.", 409, { error: "That word is already masked." })));
    await render();
    await click("Add a word");
    await type("maskedWord", dummyValue());
    await submit();
    expect(host.querySelector("[data-masked-form] [role=alert]")?.textContent).toBe("That word is already masked.");
    expect(host.querySelector<HTMLInputElement>('input[name="maskedWord"]')?.value).toBe("");
    expect(host.innerHTML).not.toContain(dummyValue());
  });

  it("never sends an empty list of bots", async () => {
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    await render();
    await click("Add a word");
    await type("maskedWord", dummyValue());
    await act(async () => { host.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]?.click(); });
    await submit();
    expect(host.querySelector("[data-masked-form] [role=alert]")?.textContent).toBe("Choose at least one bot, or All bots.");
    expect(sent("POST /api/vault/masked/words")).toHaveLength(0);
  });

  it("says in the row why a reveal was refused, in the server's words or plainly, and keeps working", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    serve("POST /api/vault/masked/s1/reveal", refuse(new ApiError("Only the owner can reveal this.", 403, { error: "Only the owner can reveal this." })));
    serve("POST /api/vault/masked/word%3Aw1/reveal", refuse(new ApiError("403 Forbidden", 403, {})));
    await render();
    await click("Reveal Dummy API key");
    await click("Reveal Example word");
    expect(row("vault-secret")?.querySelector("[role=alert]")?.textContent).toBe("Only the owner can reveal this.");
    expect(row("custom")?.querySelector("[role=alert]")?.textContent).toBe("Only the owner at their own computer, or an admin, can do this.");
    expect(host.textContent).not.toContain("403");
    expect(button("Reveal Dummy API key")?.disabled).toBe(false);
  });

  it("treats a reveal answer without a value as a failed reveal", async () => {
    serve("GET /api/vault/masked", answer(LISTING));
    serve("POST /api/vault/masked/s1/reveal", answer({}));
    await render();
    await click("Reveal Dummy API key");
    expect(row("vault-secret")?.querySelector("[role=alert]")?.textContent).toBe("Could not reveal this value. Try again.");
    expect(button("Hide Dummy API key")).toBeUndefined();
  });

  it("shows loading, then the empty line when only locked values are masked", async () => {
    let release: (value: unknown) => void = () => {};
    serve("GET /api/vault/masked", () => new Promise((resolve) => { release = resolve; }));
    await render();
    expect(host.textContent).toContain("Loading masked words…");
    release({ entries: [LOCKED], scrubbers: [] });
    await settle();
    expect(host.textContent).not.toContain("Loading masked words…");
    expect(host.textContent).toContain("No words of your own are masked yet.");
  });

  it("says when the list could not load, and Try again loads it", async () => {
    serve("GET /api/vault/masked", refuse(new TypeError("Failed to fetch")));
    await render();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not load masked words.");
    serve("GET /api/vault/masked", answer(LISTING));
    await click("Try again");
    expect(row("vault-secret")).not.toBeNull();
  });

  it("shows a refused list as the server's plain message, with nothing to retry", async () => {
    serve("GET /api/vault/masked", refuse(new ApiError("Only an admin can see or change what the Vault masks.", 403, { error: "Only an admin can see or change what the Vault masks." })));
    await render();
    expect(host.textContent).toContain("Only an admin can see or change what the Vault masks.");
    expect(button("Try again")).toBeUndefined();
    expect(button("Add a word")?.disabled).toBe(true);
  });

  it("treats a listing without its lists as a failed load", async () => {
    serve("GET /api/vault/masked", answer({}));
    await render();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not load masked words.");
  });
});
