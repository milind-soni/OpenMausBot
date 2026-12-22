// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MaskedListing } from "../../../../shared/vault";

type Answer = () => Promise<unknown>;
const fixture = vi.hoisted(() => ({ api: vi.fn(), routes: new Map<string, Answer>() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { bots: [{ id: "pepper", name: "Pepper" }], config: null }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/github-sign-in", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/github-sign-in")>(),
  useGithubSignIn: () => ({ phase: "ready", busy: null, refused: false, error: null, status: { state: "signed-out" } }),
}));
const { VaultPage } = await import("./DataPages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const SAVED = { id: "s1", name: "Dummy key", source: "settings", bots: "all", createdAt: 1, updatedAt: 1 };
const PLAIN = { ...SAVED, masked: false };
const listed = (secrets: unknown[]) => ({ logins: [], secrets, onePassword: { connected: false } });
const MASKED: MaskedListing = { entries: [{ id: "s1", source: "vault-secret", name: "Dummy key", bots: "all", length: 21, removable: true }], scrubbers: [] };

const answer = (value: unknown): Answer => async () => value;
function serve(route: string, reply: Answer) { fixture.routes.set(route, reply); }
const sent = (route: string) => fixture.api.mock.calls.filter(([path, init]) => `${init?.method ?? "GET"} ${path}` === route).length;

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
});

async function settle() { await act(async () => { for (let step = 0; step < 20; step++) await Promise.resolve(); }); }
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === label);
async function click(label: string) {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}`);
  await act(async () => target.click());
  await settle();
}
async function fill(name: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!input || !setter) throw new Error(`no input ${name}`);
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}

describe("Settings → Vault page", () => {
  it("reads both lists again, once each, after a change in either one", async () => {
    serve("GET /api/vault", answer(listed([])));
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    await act(async () => root.render(createElement(VaultPage)));
    await settle();
    expect([sent("GET /api/vault"), sent("GET /api/vault/masked")]).toEqual([1, 1]);

    serve("POST /api/vault/secrets", answer({ secret: SAVED }));
    serve("GET /api/vault", answer(listed([SAVED])));
    serve("GET /api/vault/masked", answer(MASKED));
    await click("Add");
    await click("Add a secret");
    await fill("secretName", "Dummy key");
    await fill("secretValue", "dummy-long-value-1234");
    await act(async () => { host.querySelector<HTMLFormElement>("[data-secret-form]")?.requestSubmit(); });
    await settle();
    expect([sent("GET /api/vault"), sent("GET /api/vault/masked")]).toEqual([2, 2]);
    expect(host.querySelector('[data-masked-row="vault-secret"]')?.textContent).toContain("Dummy key");

    serve("PATCH /api/vault/secrets/s1", answer({ secret: PLAIN }));
    serve("GET /api/vault", answer(listed([PLAIN])));
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    await click("Mask Dummy key in chat");
    expect([sent("GET /api/vault"), sent("GET /api/vault/masked")]).toEqual([3, 3]);
    expect(host.querySelector('[data-masked-row="vault-secret"]')).toBeNull();

    serve("PATCH /api/vault/secrets/s1", answer({ secret: SAVED }));
    serve("GET /api/vault", answer(listed([SAVED])));
    serve("GET /api/vault/masked", answer(MASKED));
    await click("Mask Dummy key in chat");
    expect([sent("GET /api/vault"), sent("GET /api/vault/masked")]).toEqual([4, 4]);
    serve("PATCH /api/vault/secrets/s1", answer({ secret: PLAIN }));
    serve("GET /api/vault", answer(listed([PLAIN])));
    serve("GET /api/vault/masked", answer({ entries: [], scrubbers: [] }));
    await click("Stop masking Dummy key");
    await click("Stop masking this secret");
    expect([sent("GET /api/vault"), sent("GET /api/vault/masked")]).toEqual([5, 5]);
    expect(button("Mask Dummy key in chat")?.getAttribute("aria-checked")).toBe("false");
  });
});
