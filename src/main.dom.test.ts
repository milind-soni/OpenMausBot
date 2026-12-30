// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./App", () => ({ default: () => "Team workspace" }));
vi.mock("./state/first-snapshot", () => ({ startFirstSnapshot: vi.fn() }));
vi.mock("./lib/theme/runtime", () => ({ startTheme: vi.fn(), loadTheme: vi.fn() }));

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("./lib/shared-session");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.replaceChildren();
});

it("offers a reload while the team session is stalled and opens the workspace when it arrives", async () => {
  let respond!: (response: Response) => void;
  const session = new Promise<Response>((resolve) => { respond = resolve; });
  const fetch = vi.fn((path: string) => path === "/api/auth/session" ? session : Promise.resolve(new Response(null, { status: 404 })));
  vi.stubGlobal("fetch", fetch);
  await import("./main");
  await vi.advanceTimersByTimeAsync(8_000);
  expect(fetch.mock.calls.some(([path]) => path === "/api/auth/session")).toBe(true);
  await vi.waitFor(() => expect(document.querySelector("#root button")?.textContent).toBe("Reload"));
  await vi.advanceTimersByTimeAsync(23_000);
  expect(document.querySelector("#root [role=status]")?.textContent).toBe("Taking a little longer than usual.");
  expect(document.body.textContent).not.toContain("Team workspace");
  respond(Response.json({ kind: "session", id: "member", scopes: [], team: { id: "one", name: "Team", role: "member" } }));
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toBe("Team workspace"));
});

it("keeps a reload action if startup rejects before the first render", async () => {
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  vi.doMock("./lib/shared-session", () => ({
    readSharedSessionState: async () => { throw new Error("private session detail"); },
  }));
  await import("./main");
  await vi.waitFor(() => expect(document.querySelector("#root [role=alert]")?.textContent).toBe("This page hit an error."));
  await vi.advanceTimersByTimeAsync(31_000);
  expect(document.body.textContent).not.toContain("private session detail");
  expect(document.body.textContent).not.toContain("Team workspace");
  document.querySelector<HTMLButtonElement>("#root button")?.click();
  expect(reload).toHaveBeenCalledOnce();
});

it("never replaces an open workspace with the slow startup notice", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path === "/api/auth/session"
    ? Response.json({ kind: "loopback" })
    : new Response(null, { status: 404 })));
  await import("./main");
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toBe("Team workspace"));
  await vi.advanceTimersByTimeAsync(31_000);
  expect(document.querySelector("#root")?.textContent).toBe("Team workspace");
});
