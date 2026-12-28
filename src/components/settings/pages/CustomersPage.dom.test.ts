// @vitest-environment happy-dom
// Settings → Customers in a real DOM over a fake server: what an admin sees, what each step sends, and where new keys
// are and are not.
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Customer, CustomerBot, CustomersView } from "../../../../shared/customers";
import { platformKeysText, type PlatformKeys } from "../../../../shared/platform-keys";
import { setLocale } from "@/lib/i18n";
import { initialState, StoreContext } from "@/state/store";
import { SettingsModal } from "../../SettingsModal";
import { menuOptions, openSelect, pickOption } from "@/testing/select";
import { fullContext } from "../settings-index";
import { SettingsShellContext, type SettingsShell, type SettingsSub } from "../settings-shell";
import { CustomersPage } from "./CustomersPage";
import { preloadSettingsPage } from "./SettingsPageBody";

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Shown = Extract<CustomersView, { shown: true }>;
const NOW = Date.now(), HOUR = 3_600_000;
const bot = (botId: string, over: Partial<CustomerBot> = {}): CustomerBot => ({ botId, name: botId[0]!.toUpperCase() + botId.slice(1), state: "on", answers: 0, failures: 0, waiting: 0, ...over });
const north = (): Customer => ({ id: "north", bots: [bot("piper", { answers: 42, failures: 1, lastFailure: "provider_limit", lastActivityAt: NOW - 2 * HOUR })] });
const keysOf = (tenant: string, botId = "piper"): PlatformKeys => ({ botId, id: "installation-1", tenant, endpoint: "https://bots.example.test/hooks/platform/v1/" + botId, key: "omp_SECRETONE", workerKey: "omw_SECRETTWO", monitorKey: "ommon_SECRETTHREE" });
const SECRET = /SECRET/;

let host: HTMLDivElement;
let root: Root;
let view: CustomersView;
let sent: { path: string; body: any }[];
/** What the server says to a change, by path. */
let answers: Record<string, (body: any) => { status?: number; body: unknown } | Response | Promise<Response>>;
let clock: number;
let saved: { name: string; text: string }[];
let copied: string[];

const instance = (instanceId: string, displayName: string, models: string[], over: object = {}) => ({
  instanceId, displayName, driverKind: instanceId, snapshot: { state: "available", authenticated: true }, models: { default: models[0], options: models.map((id) => ({ id, label: id })) }, ...over,
});
const INSTANCES = [instance("claude", "Claude", ["large", "small"]), instance("openai", "OpenAI", ["fast"], { snapshot: { state: "available", authenticated: false } }), instance("gemini", "Gemini", ["pro"])];

const shown = (over: Partial<Shown> = {}): Shown => ({ shown: true, locked: null, used: 1, limit: 25, licensed: true, customers: [north()], engines: ["claude", "openai"], ...over });
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const $ = <T extends Element = HTMLElement>(selector: string) => document.body.querySelector<T & HTMLElement>(selector);
/** What a poll's answer draws, once it is there. */
const drawn = async (selector: string) => {
  for (let i = 0; i < 100 && !$(selector); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  return $(selector);
};
const text = () => document.body.textContent!.replaceAll("\u00a0", " ");
const click = async (selector: string) => {
  const target = $(selector);
  if (!target) throw new Error("nothing at " + selector);
  await act(async () => target.click());
  await settle();
};
const type = async (selector: string, value: string) => {
  const input = $<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async (selector: string) => { await act(async () => { $<HTMLFormElement>(selector)!.requestSubmit(); }); await settle(); };
const field = (label: string) => [...document.querySelectorAll("[data-settings-field]")].find((one) => one.querySelector("label > span")?.textContent === label)!;
const confirmButton = () => $<HTMLButtonElement>("[data-customer-confirm]")!;
/** Types a customer's ID where a step asks for it, and presses its button. */
const sure = async (id: string) => { await type("[data-customer-typed]", id); await click("[data-customer-confirm]"); };
const dialog = () => $("[role=dialog]");

let sub: SettingsSub | null;
const go = vi.fn<SettingsShell["go"]>();
function Page() {
  const [action, setAction] = useState<ReactNode>(null);
  const shell: SettingsShell = { ctx: fullContext({ customers: true }), place: { name: "acme", kind: "server", color: null, named: false } as never, page: "customers", anchor: null, go, setHeaderAction: setAction, setSub: (next) => { sub = next; } };
  return createElement(SettingsShellContext.Provider, { value: shell }, createElement("header", null, action), createElement(CustomersPage));
}
/** Opens the page anew on what the server would show, and waits until it takes a press. */
async function open(next: CustomersView = shown(), seconds = 1, page: ReactNode = createElement(Page)) {
  view = next;
  await act(async () => root.unmount());
  root = createRoot(host);
  const state = { ...initialState, instances: INSTANCES, config: { customers: true }, appSettingsSection: "customers" };
  await act(async () => root.render(createElement(StoreContext.Provider, { value: { state, dispatch: vi.fn() } as never }, page)));
  await settle();
  clock += seconds * 1_000;
}

beforeEach(() => {
  setLocale("en");
  sent = [];
  saved = [];
  copied = [];
  sub = null;
  go.mockReset();
  clock = 50_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  answers = {
    "/api/customers": (body) => ({ status: 201, body: { view: { ...view, customers: [...(view as Shown).customers, { id: body.customer, bots: [bot("alma", { name: body.name })] }] }, keys: [keysOf(body.customer, "alma")], failed: [] } }),
    "/api/customers/change": (body) => ({ body: { view, keys: body.action === "keys" ? [keysOf(body.customer, body.botId)] : [], failed: [] } }),
    "/api/customers/test": () => ({ status: 202, body: { id: "test-" + sent.length } }),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(String(input), "http://127.0.0.1").pathname;
    if ((init?.method ?? "GET") === "GET") return path === "/api/customers" ? Response.json(view) : Response.json({ status: "running" });
    const body = JSON.parse(String(init!.body));
    sent.push({ path, body });
    const answer = await answers[path]!(body);
    return answer instanceof Response ? answer : Response.json(answer.body, { status: answer.status ?? 200 });
  }));
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (words) => { copied.push(words); });
  const blobs = new Map<string, Blob>();
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobs.set("blob:keys", blob as Blob); return "blob:keys"; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const { download } = this;
    void blobs.get(this.href)?.text().then((words) => saved.push({ name: download, text: words }));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  while ($("[data-keys-done]")) {
    await click("[data-keys-done]");
    if ($("[data-keys-close-anyway]")) await click("[data-keys-close-anyway]");
  }
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the list", () => {
  it("shows each customer by its ID with its bots, its state and what came in the last seven days", async () => {
    await open(shown({ used: 3, customers: [north(), { id: "harbour", bots: [bot("alma", { state: "off", paused: true }), bot("otto", { state: "off", paused: true }), bot("remy", { state: "off", paused: true })] }, { id: null, bots: [bot("ines")] }] }));
    const row = (id: string) => $(`[data-customer="${id}"]`)!.textContent!.replaceAll("\u00a0", " ");
    expect(row("north")).toContain("northPiper · 42 answered · 1 failed · 2 hours ago");
    expect($('[data-customer="north"] [data-customer-access]')!.dataset.customerAccess).toBe("on");
    expect(row("harbour")).toContain("3 bots · No messages in 7 days");
    expect(row("harbour")).toContain("Stopped");
    expect(text()).toContain("3 of 25 customers");
    expect(text(), "the words the Spending page uses").toContain("Not linked to a customer");
    expect(document.querySelectorAll("[data-customer]"), "work without a customer has nothing to open").toHaveLength(2);
    expect($("[data-customers-sandbox-off]")).toBeNull();
  });

  it("says in one line what a customer is when there is none, and offers to add one", async () => {
    await open(shown({ used: 0, customers: [] }));
    expect(text()).toContain("A customer is a company that uses your bots inside your own product.");
    expect(document.querySelectorAll("[data-add-customer-open]")).toHaveLength(1);
    await click("[data-add-customer-open]");
    expect($("[data-add-customer]")).not.toBeNull();
  });

  it("offers no more than the licence allows, and says what one customer without a licence is", async () => {
    await open(shown({ used: 25 }));
    expect($("[data-add-customer-open]")).toBeNull();
    await open(shown({ used: 1, limit: 1, licensed: false }));
    expect($("[data-add-customer-open]")).toBeNull();
    await open(shown({ used: 0, limit: 1, licensed: false, customers: [] }));
    expect($("[data-add-customer-open]")).not.toBeNull();
  });

  it("shows a name with markup or turning marks as plain words, and tells two IDs apart that differ in capitals", async () => {
    await open(shown({ used: 2, customers: [{ id: "acme", bots: [bot("piper", { name: "<b>Piper</b>\u202e" })] }, { id: "Acme", bots: [bot("alma", { name: "\u05d0\u05dc\u05de\u05d4" })] }] }));
    expect(host.querySelector("b")).toBeNull();
    expect(text()).toContain("<b>Piper</b> ·");
    expect(text()).not.toMatch(/\u202e/);
    expect(text(), "set apart, so it can't turn the words around it").toContain("\u2068\u05d0\u05dc\u05de\u05d4\u2069");
    expect($('[data-customer="acme"]')!.textContent).toContain("Not the same as Acme");
    expect($('[data-customer="Acme"]')!.textContent).toContain("Not the same as acme");
    await click('[data-customer="Acme"]');
    expect($("[data-customer-twin]")!.textContent).toBe("Not the same as acme");
  });

  it("breaks or cuts an ID of 96 letters wherever it stands, so it never leaves its column", async () => {
    const id = "a".repeat(96), other = "A".repeat(96);
    const held = () => {
      const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const loose: string[] = [];
      let seen = 0;
      while (texts.nextNode()) {
        if (!texts.currentNode.textContent!.toLowerCase().includes(id)) continue;
        seen++;
        if (!texts.currentNode.parentElement!.closest(".break-words, .break-all, .truncate")) loose.push(texts.currentNode.parentElement!.outerHTML.slice(0, 120));
      }
      expect(loose).toEqual([]);
      return seen;
    };
    await open(shown({ used: 2, customers: [{ id, bots: [bot("piper")] }, { id: other, bots: [bot("alma")] }] }));
    expect(held(), "two rows, each naming the other").toBe(4);
    await click("[data-add-customer-open]");
    await type("[data-add-customer] input", id.slice(1) + "A");
    expect(held(), "the field's warning, over the list").toBe(5);
    await click("[role=dialog] [aria-label=Close]");
    await click(`[data-customer="${id}"]`);
    await click("[data-customer-stop]");
    expect(held(), "the other's name, the step's title and what to type").toBe(3);
  });

  it("warns when the bots' sandbox is off, on the list and on a customer", async () => {
    await open(shown({ sandboxOff: true }));
    expect($("[data-customers-sandbox-off]")!.textContent).toContain("a bot that can run commands can act as you here, and make or replace your customers' keys");
    expect($<HTMLAnchorElement>("[data-customers-sandbox-off] a")!.href).toMatch(/platform-operators\.md#keep-bots-away-from-your-customers-keys$/);
    await click('[data-customer="north"]');
    expect($("[data-customers-sandbox-off]")).not.toBeNull();
  });
});

describe("a browser that may only look", () => {
  const LOCKS: [Partial<Shown>, string, string | null][] = [
    [{ locked: "confirm_on_server", command: "openmausbot pair" }, "run this on the server and open its link in this browser", "openmausbot pair"],
    [{ locked: "confirm_on_server" }, "This browser needs a sign-in link made on the server itself.", null],
    [{ locked: "admin_origin_required", adminOrigin: "https://admin.example.test", command: "openmausbot pair" }, "https://admin.example.test", "openmausbot pair"],
    [{ locked: "https_required" }, "This page is open over plain http.", null],
    [{ locked: "own_page_required" }, "Open this page at the server's own address.", null],
  ];
  it.each(LOCKS)("%o: sees every customer, no button, and how to get a sign-in that can make changes", async (lock, words, command) => {
    await open(shown({ ...lock, customers: [north(), { id: "harbour", bots: [bot("alma", { state: "off", paused: true })] }] }));
    expect($("[data-customers-locked]")!.textContent).toContain("You can look, but not make changes.");
    expect($("[data-customers-locked]")!.textContent).toContain(words);
    expect($("[data-customers-locked] code")?.textContent ?? null).toBe(command);
    if (command) {
      await click("[data-customers-locked] button");
      expect(copied).toEqual([command]);
    }
    expect($("[data-add-customer-open]")).toBeNull();
    for (const id of ["north", "harbour"]) {
      await click(`[data-customer="${id}"]`);
      for (const gone of ["[data-customer-stop]", "[data-customer-start]", "[data-customer-remove]", "[data-customer-keys-replace]", "[data-settings-block=customer-test]"]) expect($(gone), gone).toBeNull();
      await act(async () => sub!.onBack());
      await settle();
    }
  });

  it("in the desktop app's window, names the place there that takes the link", async () => {
    vi.stubGlobal("ogb", { remoteClient: { active: true }, workspaces: { add: vi.fn() } });
    await open(shown({ locked: "confirm_on_server", command: "openmausbot pair" }));
    expect($("[data-customers-locked]")!.textContent).toContain("run this on the server and paste its link under ＋ → Connect to another computer:");
    expect(text()).not.toContain("in this browser");
    expect($("[data-customers-locked] code")!.textContent).toBe("openmausbot pair");
  });
});

describe("a list that stays true while the page is open", () => {
  const reads = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input).endsWith("/api/customers") && init?.method === undefined).length;
  const comesBack = async () => { await act(async () => { window.dispatchEvent(new Event("focus")); }); await settle(); };
  const seen = async (state: "visible" | "hidden") => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle();
  };

  it("takes changes once this browser's sign-in may make them, a second after its buttons are there", async () => {
    await open(shown({ locked: "confirm_on_server", command: "openmausbot pair" }), 60);
    view = shown();
    await comesBack();
    expect($("[data-customers-locked]")).toBeNull();
    await click("[data-add-customer-open]");
    expect(dialog(), "they came while the person was looking elsewhere").toBeNull();
    clock += 1_000;
    await click("[data-add-customer-open]");
    expect(dialog()).not.toBeNull();
  });

  it("is read again every half minute while the page can be seen, and never twice at once", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const later = async (seconds: number) => { await act(async () => { vi.advanceTimersByTime(seconds * 1_000); }); await settle(); };
      await open();
      await click('[data-customer="north"]');
      expect(reads()).toBe(1);
      view = shown({ customers: [{ id: "north", bots: [bot("piper", { answers: 43 })] }] });
      await later(29);
      expect(reads()).toBe(1);
      await later(1);
      expect(reads()).toBe(2);
      expect(text()).toContain("43 answered");
      await seen("hidden");
      await later(300);
      expect(reads(), "nobody can see it").toBe(2);
      await seen("visible");
      expect(reads()).toBe(3);

      const plain = vi.mocked(fetch).getMockImplementation()!;
      let arrive = () => {};
      vi.mocked(fetch).mockImplementation(async (input, init) => { await new Promise<void>((resolve) => { arrive = resolve; }); return plain(input, init); });
      await later(120);
      await comesBack();
      expect(reads(), "one is still on its way").toBe(4);
      vi.mocked(fetch).mockImplementation(plain);
      await act(async () => arrive());
      await later(30);
      expect(reads()).toBe(5);
      await act(async () => root.unmount());
      vi.advanceTimersByTime(300_000);
      expect(reads(), "the page is closed").toBe(5);
    } finally { vi.useRealTimers(); }
  });

  it("leaves an open dialog, what is typed and the customer on the screen alone, and tells a later press what changed", async () => {
    await open(shown({ used: 2, customers: [north(), { id: "south", bots: [bot("alma")] }] }));
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    await type("[data-customer-typed]", "nor");
    const field = $("[data-customer-typed]");
    expect(document.activeElement).toBe(field);
    view = shown({ customers: [{ id: "south", bots: [bot("alma")] }] });
    const before = reads();
    await comesBack();
    expect(reads(), "not even asked for").toBe(before);
    expect($<HTMLInputElement>("[data-customer-typed]")!.value).toBe("nor");
    expect(document.activeElement).toBe(field);
    await click("[role=dialog] .ui-button");
    await type("[data-settings-block=customer-test] input", "Hello");
    await comesBack();
    expect(reads()).toBe(before + 1);
    expect(sub!.title).toBe("north");
    expect($<HTMLInputElement>("[data-settings-block=customer-test] input")!.value).toBe("Hello");
    answers["/api/customers/change"] = () => ({ status: 404, body: { error: "no_such_customer" } });
    await click("[data-customer-stop]");
    await sure("north");
    expect(sub, "asked for with that press").toBeNull();
    expect([...document.querySelectorAll<HTMLElement>("[data-customer]")].map((row) => row.dataset.customer)).toEqual(["south"]);
    view = shown({ used: 2, customers: [north(), { id: "south", bots: [bot("alma")] }] });
    await comesBack();
    expect(sub, "a new customer of the same ID is not opened by itself").toBeNull();
  });

  it("keeps a test message that was typed while another admin stops the customer and turns it on again", async () => {
    await open();
    await click('[data-customer="north"]');
    await type("[data-settings-block=customer-test] input", "Where is my order?");
    view = shown({ customers: [{ id: "north", bots: [bot("piper", { state: "off", paused: true })] }] });
    await comesBack();
    expect($("[data-settings-block=customer-test]")).toBeNull();
    view = shown();
    await comesBack();
    expect($<HTMLInputElement>("[data-settings-block=customer-test] input")!.value).toBe("Where is my order?");
  });

  it("leaves the bots alone that a test message can go to while someone writes it", async () => {
    const two = (over: Partial<CustomerBot> = {}, more: Partial<Shown> = {}) => shown({ customers: [{ id: "north", bots: [bot("piper"), bot("alma", over)] }], ...more });
    const form = "[data-settings-block=customer-test]";
    const chosen = () => $(`${form} [data-select-trigger]`)?.textContent;
    await open(two());
    await click('[data-customer="north"]');
    await pickOption(`${form} [data-select-trigger]`, "alma");
    await type(`${form} input`, "Where is my");
    const field = $<HTMLInputElement>(`${form} input`)!;
    field.focus();
    for (const next of [two({ state: "off", paused: true }), two({}, { locked: "confirm_on_server" }), shown({ customers: [{ id: "north", bots: [bot("piper", { state: "off", paused: true })] }] })]) {
      view = next;
      await comesBack();
      expect(chosen()).toBe("Alma");
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe("Where is my");
    }
    view = two({ answers: 7 });
    await comesBack();
    expect(text(), "numbers are no reason to wait").toContain("7 answered");
    expect(document.activeElement).toBe(field);
    view = two({ state: "off", paused: true });
    $("[data-customer-stop]")!.focus();
    await comesBack();
    expect(chosen(), "one bot is left, so there is nothing to choose").toBeUndefined();
    expect($<HTMLInputElement>(`${form} input`)!.value).toBe("Where is my");
  });

  it("shows that another admin stopped the customer once a test message is refused for it, at once or while it waited", async () => {
    const plain = vi.mocked(fetch).getMockImplementation()!;
    const stopped = (status: number, body: unknown) => () => { view = shown({ customers: [{ id: "north", bots: [bot("piper", { state: "off", paused: true })] }] }); return Response.json(body, { status }); };
    const refused = stopped(409, { error: "customer_off" });
    for (const [send, poll] of [[refused, null], [() => Response.json({ id: "test-1" }, { status: 202 }), refused]] as const) {
      vi.mocked(fetch).mockImplementation(async (input, init) => poll && String(input).includes("/api/customers/test/") ? poll() : plain(input, init));
      answers["/api/customers/test"] = send;
      await open();
      await click('[data-customer="north"]');
      await type("[data-settings-block=customer-test] input", "Where is my order?");
      await submit("[data-settings-block=customer-test] form");
      expect($("[data-settings-block=customer-access]")!.textContent).toContain("Stopped");
      expect($("[data-customer-start]")).not.toBeNull();
    }
  });

  it("is never older than the last change", async () => {
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    await click("[role=dialog] .ui-button");
    const plain = vi.mocked(fetch).getMockImplementation()!;
    let arrive = (_answer: Response) => {};
    vi.mocked(fetch).mockImplementation((input, init) => init?.method === "POST" ? plain(input, init) : new Promise((resolve) => { arrive = resolve; }));
    await comesBack();
    answers["/api/customers/change"] = () => ({ body: { view: shown({ customers: [{ id: "north", bots: [bot("piper", { state: "off", paused: true })] }] }), keys: [], failed: [] } });
    await click("[data-customer-stop]");
    await sure("north");
    await act(async () => arrive(Response.json(shown())));
    await settle();
    expect($("[data-settings-block=customer-access]")!.textContent).toContain("Stopped");
  });
});

const ID = "[data-add-customer] label:first-of-type input";
const fill = async () => {
  await click("[data-add-customer-open]");
  await type(ID, "south");
  await act(async () => { (field("Bot name").querySelector("input") as HTMLInputElement).id = "bot-name"; (field("Instructions").querySelector("textarea") as HTMLTextAreaElement).id = "bot-instructions"; });
  await type("#bot-name", "Alma");
  await type("#bot-instructions", " Be brief. ");
};

describe("adding a customer", () => {
  it("sends what was typed, opens the customer and shows its keys once, in the command's own file format", async () => {
    await open();
    await fill();
    await submit("[data-add-customer]");
    expect(sent).toEqual([{ path: "/api/customers", body: { customer: "south", name: "Alma", instructions: "Be brief.", modelSelection: { instanceId: "claude", model: "large" } } }]);
    expect($("[data-add-customer]")).toBeNull();
    expect(sub).toMatchObject({ title: "south", back: "Customers" });
    expect($("[data-customer-keys] pre")!.textContent).toBe(platformKeysText(keysOf("south", "alma")).trimEnd());
    expect($("[data-keys-once]")!.textContent).toBe("Save these now. They are shown only this once, and nobody can show them again.");
    await click("[data-keys-download]");
    expect(saved).toEqual([{ name: "south-alma.json", text: platformKeysText(keysOf("south", "alma")) }]);
    await click("[data-keys-done]");
    expect(dialog()).toBeNull();
    expect(document.documentElement.outerHTML, "gone with the dialog").not.toMatch(SECRET);
    for (const kept of [localStorage, sessionStorage]) expect(JSON.stringify({ ...kept })).not.toMatch(SECRET);
    expect(location.href + JSON.stringify(history.state)).not.toMatch(SECRET);
  });

  it("explains an ID it can't take, one already here and one that differs only in capitals", async () => {
    await open();
    await click("[data-add-customer-open]");
    const send = () => $<HTMLButtonElement>("[data-add-customer] [type=submit]")!;
    const says = () => field("Customer ID").textContent!;
    await act(async () => { (field("Bot name").querySelector("input") as HTMLInputElement).id = "bot-name"; });
    await type("#bot-name", "Alma");
    for (const [id, words] of [["so uth", "Use only letters, digits, - and _."], ["north", "This customer is already here."]] as const) {
      await type(ID, id);
      expect(says()).toContain(words);
      expect(send().disabled, id).toBe(true);
    }
    await type(ID, "North");
    expect(says()).toContain("There is already a customer north. Capital letters matter, so this would be a second one.");
    expect(send().disabled).toBe(false);
  });

  it("offers only AIs that can answer customers here, and says why the others can't", async () => {
    await open();
    await click("[data-add-customer-open]");
    await openSelect("[data-add-customer] [data-select-trigger]");
    expect(menuOptions().map((option) => [option.textContent, option.getAttribute("aria-disabled")])).toEqual([
      ["large", null], ["small", null], ["OpenAI: not signed in", "true"], ["Gemini: can't answer customers safely", "true"]]);
    await pickOption("[data-add-customer] [data-select-trigger]", "claude small");
    await type(ID, "south");
    await act(async () => { (field("Bot name").querySelector("input") as HTMLInputElement).id = "bot-name"; });
    await type("#bot-name", "Alma");
    await submit("[data-add-customer]");
    expect(sent[0]!.body.modelSelection).toEqual({ instanceId: "claude", model: "small" });
  });

  it("sends someone with no AI that can answer customers to set one up", async () => {
    await open(shown({ engines: [] }));
    await click("[data-add-customer-open]");
    expect(dialog()!.textContent).toContain("No AI on this server can answer customers yet.");
    await act(async () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Set up AI")!.click());
    expect(go).toHaveBeenCalledWith("ai");
  });

  it("keeps the form and says in words why the server refused", async () => {
    await open();
    await fill();
    const says = async (status: number, body: object) => {
      answers["/api/customers"] = () => ({ status, body });
      await submit("[data-add-customer]");
      return $("[data-add-customer] > [role=alert]")!.textContent;
    };
    expect(await says(400, { error: "refused", words: "name must fit on one line" })).toBe("name must fit on one line");
    expect(await says(409, { error: "bot_on_page", message: "the server's own words" })).toBe("A bot was using one of these pages in a connected Chrome, so nothing was changed. Take that tab back or close it, then try again in a minute.");
    expect(await says(409, { error: "tenant_limit", limit: 25, used: 25 })).not.toContain("tenant_limit");
    expect(await says(500, { error: "some_new_code" })).toBe("That didn't work. Try again.");
    expect($<HTMLInputElement>(ID)!.value).toBe("south");
  });
});

describe("one customer", () => {
  const stopped = (): Customer => ({ id: "north", bots: [bot("piper", { state: "off", paused: true })] });

  it("stops access only after its ID was typed exactly, and says what stops, what stays and what still costs", async () => {
    await open(shown({ used: 2, customers: [{ id: "Acme", bots: [bot("piper")] }, { id: "acme", bots: [bot("alma")] }] }));
    await click('[data-customer="Acme"]');
    await click("[data-customer-stop]");
    const words = dialog()!.textContent!;
    expect(words).toContain("Stop access for Acme?");
    expect(words).toContain("Its people can no longer chat or open their earlier chats.");
    expect(words).toContain("Nothing is deleted. The same keys work again when you turn it back on.");
    expect(words).toContain("Routines and messages from your own team still run on its bots, and still cost money.");
    expect(confirmButton().disabled).toBe(true);
    await type("[data-customer-typed]", "acme");
    expect(confirmButton().disabled, "the other customer's ID").toBe(true);
    expect(dialog()!.textContent).toContain("Capital letters matter.");
    await submit("[role=dialog] form");
    expect(sent).toEqual([]);
    answers["/api/customers/change"] = () => ({ body: { view: shown({ customers: [{ id: "Acme", bots: [bot("piper", { state: "off", paused: true })] }] }), keys: [], failed: [] } });
    await sure("Acme");
    expect(sent).toEqual([{ path: "/api/customers/change", body: { action: "pause", customer: "Acme" } }]);
    expect(dialog()).toBeNull();
    expect($("[data-settings-block=customer-access]")!.textContent).toContain("StoppedIts people can't chat. Everything is kept.");
    expect($("[data-customer-stop]")).toBeNull();
    expect($("[data-settings-block=customer-test]"), "nothing to test").toBeNull();
  });

  it("shows what another admin did meanwhile when a change is refused", async () => {
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    answers["/api/customers/change"] = () => {
      view = shown({ customers: [{ id: "north", bots: [bot("piper", { state: "off", paused: true })] }] });
      return { status: 409, body: { error: "nothing_to_change" } };
    };
    await sure("north");
    expect(dialog()!.querySelector("[role=alert]")!.textContent).toBe("This has changed meanwhile. Reload the page.");
    expect($("[data-settings-block=customer-access]")!.textContent).toContain("Stopped");
  });

  it("names each bot a stop did not reach, and offers it again", async () => {
    const both = (first: CustomerBot["state"]): Customer => ({ id: "north", bots: [bot("piper", first === "off" ? { state: "off", paused: true } : {}), bot("alma")] });
    await open(shown({ customers: [both("on")] }));
    answers["/api/customers/change"] = () => ({ body: { view: shown({ customers: [both("off")] }), keys: [], failed: [{ botId: "alma", error: "busy" }] } });
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    await sure("north");
    const access = $("[data-settings-block=customer-access]")!;
    expect(access.textContent).toContain("Partly stopped");
    expect(access.querySelector("[role=alert]")!.textContent).toBe("Some bots are still on. Try again. Alma: The bot is busy. Try again in a moment.");
    expect($("[data-customer-stop]")).not.toBeNull();
  });

  it("turns a stopped customer on with its own keys, and one on hold with new ones shown once", async () => {
    await open(shown({ customers: [stopped()] }));
    await click('[data-customer="north"]');
    await click("[data-customer-start]");
    expect(dialog()!.textContent).toContain("Its people can chat again at once, and its keys stay the same.");
    expect(dialog()!.textContent).not.toContain("new keys");
    await click("[role=dialog] .ui-button");
    expect(dialog()).toBeNull();

    await open(shown({ customers: [{ id: "north", bots: [bot("piper", { state: "hold", blocked: "recovery_required" })] }] }));
    answers["/api/customers/change"] = (body) => ({ body: { view: shown(), keys: [keysOf(body.customer)], failed: [] } });
    await click('[data-customer="north"]');
    await click("[data-customer-start]");
    expect(dialog()!.textContent).toContain("A bot on hold gets new keys, which are shown once.");
    expect(dialog()!.textContent).not.toContain("its keys stay the same");
    await sure("north");
    expect(sent.at(-1)!.body).toEqual({ action: "resume", customer: "north" });
    expect($("[data-customer-keys] pre")!.textContent).toContain("omp_SECRETONE");
  });

  it("says of each of its bots what turning on does to the keys, and offers it only where it can do something", async () => {
    const off = bot("piper", { state: "off", paused: true }), held = bot("alma", { state: "hold", blocked: "recovery_required" });
    const start = async (...bots: CustomerBot[]) => {
      await open(shown({ customers: [{ id: "north", bots }] }));
      await click('[data-customer="north"]');
      if (!$("[data-customer-start]")) return null;
      await click("[data-customer-start]");
      return [...dialog()!.querySelectorAll("p")].map((one) => one.textContent);
    };
    const newKeys = "A bot on hold gets new keys, which are shown once. Your product needs them before anyone can chat with that bot.";
    expect(await start(off, held)).toEqual(["The stopped bots answer again at once, with the same keys.", newKeys]);
    expect(await start(bot("otto"), held)).toEqual([newKeys]);
    expect(await start(bot("otto"), off)).toEqual(["Its people can chat again at once, and its keys stay the same."]);
    expect(await start(bot("otto"), { ...held, detached: true }), "that one needs a command on the server").toBeNull();
    expect($("[data-customer-stop]")).not.toBeNull();
  });

  it("replaces one bot's keys, and says what happens to the old ones in each state", async () => {
    const effect = async (customer: Customer) => {
      await open(shown({ customers: [customer] }));
      await click('[data-customer="north"]');
      await click('[data-customer-keys-replace="piper"]');
      return dialog()!.textContent!;
    };
    expect(await effect(stopped())).toContain("This customer is stopped, so the new ones work once you turn it on.");
    expect(await effect({ id: "north", bots: [bot("piper", { state: "hold", blocked: "recovery_required" })] })).toContain("This bot answers again as soon as your product has the new ones.");
    expect(await effect(north())).toContain("The old keys stop working at once.");
    await sure("north");
    expect(sent).toEqual([{ path: "/api/customers/change", body: { action: "keys", customer: "north", botId: "piper" } }]);
    expect(dialog()!.textContent).toContain("Keys for north");
  });

  it("tells two bots with the same name apart by their IDs, wherever one of them is chosen or named", async () => {
    await open(shown({ customers: [{ id: "north", bots: [bot("piper"), bot("piper-2", { name: "Piper" }), bot("alma")] }] }));
    await click('[data-customer="north"]');
    const names = ["Piper (piper)", "Piper (piper-2)", "Alma"];
    expect([...document.querySelectorAll("[data-settings-block=customer-bots] [role=group]")].map((row) => document.getElementById(row.getAttribute("aria-labelledby")!)!.textContent)).toEqual(names);
    await openSelect("[data-settings-block=customer-test] [data-select-trigger]");
    expect(menuOptions().map((option) => option.textContent)).toEqual(names);
    answers["/api/customers/change"] = () => ({ body: { view, keys: [keysOf("north", "piper"), keysOf("north", "piper-2")], failed: [] } });
    await click('[data-customer-keys-replace="piper-2"]');
    expect(dialog()!.getAttribute("aria-label")).toBe("Replace the keys of Piper (piper-2)?");
    await sure("north");
    expect($('[data-customer-keys="piper-2"]')!.textContent).toContain("Piper (piper-2)");
  });

  it("removes a customer after its ID was typed, saying what is deleted, and goes back to the list", async () => {
    await open(shown({ used: 2, customers: [north(), { id: "south", bots: [bot("alma")] }] }));
    answers["/api/customers/change"] = () => ({ body: { view: shown({ customers: [{ id: "south", bots: [bot("alma")] }] }), keys: [], failed: [] } });
    await click('[data-customer="north"]');
    await click("[data-customer-remove]");
    expect(dialog()!.textContent).toContain("the history your product reads from this server is deleted. This can't be undone.");
    await sure("north");
    expect(sent[0]!.body).toEqual({ action: "remove", customer: "north", confirm: "north" });
    expect(dialog()).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>("[data-customer]")].map((row) => row.dataset.customer)).toEqual(["south"]);
  });

  it("says how to add the next customer once the only one without a licence is gone, which this page can't", async () => {
    await open(shown({ limit: 1, licensed: false }));
    answers["/api/customers/change"] = () => ({ body: { view: { shown: false }, keys: [], failed: [] } });
    await click('[data-customer="north"]');
    await click("[data-customer-remove]");
    await sure("north");
    expect($("[data-customers-none]")!.textContent).toBe("There are no customers here now. Add the next one with a command on the server. Learn more");
    expect($<HTMLAnchorElement>("[data-customers-none] a")!.href).toMatch(/platform-operators\.md#on-the-server-itself$/);
    expect(text()).not.toContain("Add one to get its keys.");
  });

  it("sends a test message that a person typed, and shows the answer or why there is none", async () => {
    const results: unknown[] = [{ status: "running" }, { status: "answered", reply: "<i>Hello</i>\nHow can I help?" }];
    const plain = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => String(input).includes("/api/customers/test/") ? Response.json(results.shift()) : plain(input, init));
    await open(shown({ customers: [{ id: "north", bots: [bot("piper"), bot("alma"), bot("otto", { state: "off", paused: true })] }] }));
    await click('[data-customer="north"]');
    const form = "[data-settings-block=customer-test] form", input = form + " input";
    expect($<HTMLButtonElement>(form + " [type=submit]")!.disabled, "nothing typed yet").toBe(true);
    await openSelect(form + " [data-select-trigger]");
    expect(menuOptions().map((option) => option.textContent), "bots that are on").toEqual(["Piper", "Alma"]);
    await pickOption(form + " [data-select-trigger]", "alma");
    await type(input, " Where is my order? ");
    await submit(form);
    expect(sent).toEqual([{ path: "/api/customers/test", body: { customer: "north", botId: "alma", message: "Where is my order?" } }]);
    expect(text()).toContain("Waiting for the answer…");
    expect((await drawn("[data-customer-reply]"))!.textContent).toBe("<i>Hello</i>\nHow can I help?");
    results.push({ status: "failed", reason: "engine_auth" });
    await submit(form);
    expect((await drawn(form + " [role=alert]"))!.textContent).toBe("The bot's AI isn't signed in. Sign in under Settings → AI.");
    answers["/api/customers/test"] = () => ({ status: 429, body: { error: "too_many_tests" } });
    await submit(form);
    expect($(form + " [role=alert]")!.textContent).toBe("You can send each bot five test messages a minute. Wait a moment, then try again.");
  });

  it("says what a customer that only the server can bring back needs, and offers to remove it", async () => {
    await open(shown({ customers: [{ id: "north", bots: [bot("piper", { state: "hold", blocked: "recovery_required", detached: true })] }] }));
    await click('[data-customer="north"]');
    expect(text()).toContain("Only commands on the server can bring this one back.");
    for (const gone of ["[data-customer-stop]", "[data-customer-start]", "[data-customer-keys-replace]"]) expect($(gone), gone).toBeNull();
    expect($("[data-customer-remove]")).not.toBeNull();
  });
});

describe("a change whose answer never came", () => {
  const LOST: [string, () => Response][] = [
    ["the connection dropped", () => { throw new TypeError("Failed to fetch"); }],
    ["a proxy sent its own error page", () => new Response("<html><h1>502 Bad Gateway</h1></html>", { status: 502, headers: { "content-type": "text/html" } })],
    ["the answer was cut off", () => new Response('{"view":{"shown":true,"customers":[', { headers: { "content-type": "application/json" } })],
  ];
  const CHANGE = "/api/customers/change";
  /** The server makes the change, so its list shows `next` from then on, and `lost` is all that comes back. */
  const made = (next: Shown, lost: () => Response) => () => { view = next; return lost(); };
  const alert = () => dialog()!.querySelector("[role=alert]:not([data-customer-twin])")!.textContent;

  it.each(LOST)("says that the customer may have been added when %s, and reads the list again", async (_name, lost) => {
    await open();
    await fill();
    answers["/api/customers"] = made(shown({ used: 2, customers: [north(), { id: "south", bots: [bot("alma")] }] }), lost);
    await submit("[data-add-customer]");
    expect($("[data-add-customer] > [role=alert]")!.textContent).toBe("The server's answer didn't arrive. If south is in the list now, it was added: replace its keys to get new ones.");
    expect($('[data-customer="south"]'), "behind the form").not.toBeNull();
    expect(field("Customer ID").textContent).toContain("This customer is already here.");
  });

  it.each(LOST)("says that the old keys may be gone when %s, reads the list again, and the next press brings new ones", async (_name, lost) => {
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-keys-replace]");
    const plain = answers[CHANGE]!;
    answers[CHANGE] = made(shown({ customers: [{ id: "north", bots: [bot("piper", { answers: 43 })] }] }), lost);
    await sure("north");
    expect(alert()).toBe("The server's answer didn't arrive. The old keys may no longer work. Replace the keys again to get new ones.");
    expect(text()).toContain("43 answered");
    answers[CHANGE] = plain;
    await click("[data-customer-confirm]");
    expect($("[data-customer-keys] pre")!.textContent).toContain("omp_SECRETONE");
  });

  it("says it for every other change, with the keys' words only where new keys were made", async () => {
    const [, page] = LOST[1]!, off = (over: Partial<CustomerBot> = {}): Customer => ({ id: "north", bots: [bot("piper", { state: "off", paused: true, ...over })] });
    const after = async (customer: Customer, step: string, next: Customer) => {
      await open(shown({ customers: [customer] }));
      await click('[data-customer="north"]');
      await click(step);
      answers[CHANGE] = made(shown({ customers: [next] }), page);
      await sure("north");
      return alert();
    };
    const done = "The server's answer didn't arrive, so this may have been done. Look at the customer before you try again.";
    expect(await after(north(), "[data-customer-stop]", off())).toBe(done);
    expect($("[data-settings-block=customer-access]")!.textContent, "what is true now").toContain("Stopped");
    expect(await after(off(), "[data-customer-start]", north())).toBe(done);
    expect(await after({ id: "north", bots: [bot("piper", { state: "hold", blocked: "recovery_required" })] }, "[data-customer-start]", north())).toContain("The old keys may no longer work.");
    expect(await after(north(), "[data-customer-remove]", north())).toBe(done);
  });

  const TEST = "[data-settings-block=customer-test] form", UNHEARD = "The answer didn't get here. Look in the bot's chats before you send this again.";
  const typeTest = async () => {
    await open();
    await click('[data-customer="north"]');
    await type(TEST + " input", "Hello");
  };
  /** Answers the page's questions about a test message with `next`, one after the other, and gives the waits between them. */
  const polled = (...next: (() => Response | Promise<Response>)[]) => {
    const plain = vi.mocked(fetch).getMockImplementation()!, later = window.setTimeout, waits: number[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => String(input).includes("/api/customers/test/") ? next.shift()!() : plain(input, init));
    vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, ms = 0) => { if (ms) waits.push(ms); return later(run, 0); }) as never);
    return waits;
  };

  it.each(LOST)("says that the bot may answer a test message all the same when %s", async (_name, lost) => {
    answers["/api/customers/test"] = lost;
    await typeTest();
    await submit(TEST);
    expect($(TEST + " [role=alert]")!.textContent).toBe(UNHEARD);
    expect(text()).not.toContain("Waiting for the answer");
  });

  it("goes on waiting for a test message's answer while the questions about it get lost, and asks less and less often", async () => {
    const lost = LOST.map(([, answer]) => answer);
    let hear = (_answer: Response) => {};
    await typeTest();
    const waits = polled(() => Response.json({ status: "running" }), ...lost, ...lost, () => new Promise((resolve) => { hear = resolve; }), lost[0]!, () => Response.json({ status: "answered", reply: "Hi there" }));
    await submit(TEST);
    await settle();
    expect(waits).toEqual([1_000, 1_000, 2_000, 4_000, 8_000, 16_000, 16_000]);
    expect(text()).toContain("Waiting for the answer…");
    expect($(TEST + " [role=alert]")).toBeNull();
    hear(Response.json({ status: "running" }));
    for (let i = 0; i < 4; i++) await settle();
    expect($("[data-customer-reply]")!.textContent).toBe("Hi there");
    expect(waits.slice(7), "often again once one arrived").toEqual([1_000, 1_000]);
  });

  it("says where the answer to a test message is when the server no longer knows of it", async () => {
    await typeTest();
    polled(() => Response.json({ status: "running" }), () => Response.json({ error: "no_such_test" }, { status: 404 }));
    await submit(TEST);
    expect((await drawn(TEST + " [role=alert]"))!.textContent).toBe(UNHEARD);
    expect(text()).not.toContain("Waiting for the answer");
  });
});

describe("new keys on the screen", () => {
  const issue = async () => {
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-keys-replace]");
    await sure("north");
    expect($("[data-customer-keys] pre")!.textContent).toContain("omp_SECRETONE");
    expect(document.activeElement).toBe($("[data-keys-download]"));
  };
  const words = () => $("[data-keys-once]")!.textContent;
  const footer = () => [...$("[data-keys-done]")!.parentElement!.children].map((button) => button.textContent);

  it.each<[string, () => Promise<void>]>([
    ["Done", () => click("[data-keys-done]")],
    ["the cross", () => click("[data-dialog-title] button")],
    ["Escape", () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })],
    ["a press beside the dialog", () => act(async () => { dialog()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); })],
  ])("don't go unsaved with %s, however often: only the button that says so closes them", async (_name, press) => {
    await issue();
    expect(footer()).toEqual(["Done"]);
    for (let times = 0; times < 3; times++) await press();
    expect($("[data-customer-keys]")).not.toBeNull();
    expect(words()).toContain("You haven't saved these keys yet.");
    expect(footer(), "Done keeps its place, at the right").toEqual(["Close anyway", "Done"]);
    await click("[data-keys-close-anyway]");
    expect(dialog()).toBeNull();
  });

  it("close with Done once every one of them was copied or downloaded, each under its bot's name", async () => {
    answers["/api/customers/change"] = () => ({ body: { view: shown({ customers: [{ id: "north", bots: [bot("piper"), bot("alma")] }] }), keys: [keysOf("north"), keysOf("north", "alma")], failed: [] } });
    await issue();
    expect([...document.querySelectorAll("[data-customer-keys]")].map((one) => one.firstElementChild!.textContent)).toEqual(["Piper", "Alma"]);
    await click('[data-customer-keys="piper"] [data-keys-copy]');
    expect(copied).toEqual([platformKeysText(keysOf("north"))]);
    await click("[data-keys-done]");
    expect(words(), "Alma's are still unsaved").toContain("You haven't saved these keys yet.");
    await click('[data-customer-keys="alma"] [data-keys-download]');
    expect(footer()).toEqual(["Done"]);
    await click("[data-keys-done]");
    expect(dialog()).toBeNull();
  });

  it("stay when the page that asked for them is gone, also when it went before the answer came", async () => {
    await issue();
    await act(async () => root.unmount());
    expect(host.childElementCount).toBe(0);
    expect($("[data-customer-keys] pre")!.textContent).toContain("omp_SECRETONE");
    await click("[data-keys-copy]");
    await click("[data-keys-done]");
    expect(document.documentElement.outerHTML).not.toMatch(SECRET);

    root = createRoot(host);
    const plain = vi.mocked(fetch).getMockImplementation()!;
    let arrive = () => {};
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method === "POST") await new Promise<void>((resolve) => { arrive = resolve; });
      return plain(input, init);
    });
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-keys-replace]");
    await sure("north");
    await act(async () => root.unmount());
    expect(dialog()).toBeNull();
    await act(async () => arrive());
    await settle();
    expect($("[data-customer-keys] pre")!.textContent).toContain("omp_SECRETONE");
  });

  const leaves = async () => {
    const event = new Event("beforeunload", { cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    return !event.defaultPrevented;
  };

  it("make the browser ask before it leaves the page while one is unsaved, and say why", async () => {
    await issue();
    expect(await leaves()).toBe(false);
    expect(words()).toContain("You haven't saved these keys yet.");
    await click("[data-keys-copy]");
    expect(await leaves(), "saved").toBe(true);
    await click("[data-keys-done]");
    await issue();
    expect(await leaves()).toBe(false);
    await click("[data-keys-close-anyway]");
    expect(await leaves(), "gone").toBe(true);
  });

  it("never hold the desktop app's window, which would stay without asking", async () => {
    vi.stubGlobal("ogb", {});
    await issue();
    expect(await leaves()).toBe(true);
  });
});

describe("a press that may not have been meant for this page", () => {
  const visible = (state: "visible" | "hidden") => act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });

  const again = () => [...document.querySelectorAll("[role=status]")].some((one) => one.textContent === "That was too quick. Press again.");

  it("opens and changes nothing in the page's first second but asks for another press, which works after it", async () => {
    await open(shown(), 0.9);
    expect(again()).toBe(false);
    await click("[data-add-customer-open]");
    expect(dialog()).toBeNull();
    expect(again()).toBe(true);
    await click('[data-customer="north"]');
    for (const step of ["[data-customer-stop]", "[data-customer-remove]", "[data-customer-keys-replace]"]) {
      await click(step);
      expect(dialog(), step).toBeNull();
    }
    await type("[data-settings-block=customer-test] input", "Hello");
    await submit("[data-settings-block=customer-test] form");
    expect(sent).toEqual([]);
    expect(again()).toBe(true);
    clock += 100;
    await settle();
    expect([dialog(), sent], "no early press is made up for").toEqual([null, []]);
    await click("[data-customer-stop]");
    expect(dialog()).not.toBeNull();
    expect(again()).toBe(false);
  });

  it("waits a second again when the tab was hidden and comes back, with a step still open for the keyboard", async () => {
    await open();
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    await type("[data-customer-typed]", "north");
    await visible("hidden");
    clock += 60_000;
    await submit("[role=dialog] form");
    await visible("visible");
    clock += 999;
    await submit("[role=dialog] form");
    expect(sent).toEqual([]);
    expect(again()).toBe(true);
    expect(confirmButton().disabled, "a disabled button would lose the keyboard's place").toBe(false);
    clock += 1;
    await submit("[role=dialog] form");
    expect(sent).toHaveLength(1);
  });

  it("closes the open step when the Back button brings the page back, and keeps keys nobody can show again", async () => {
    const back = (persisted: boolean) => act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted })); });
    await open();
    await click("[data-add-customer-open]");
    await back(false);
    expect($("[data-add-customer]"), "an ordinary load").not.toBeNull();
    await back(true);
    expect($("[data-add-customer]")).toBeNull();
    await click("[data-add-customer-open]");
    expect($("[data-add-customer]"), "its first second again").toBeNull();
    clock += 1_000;
    await click('[data-customer="north"]');
    await click("[data-customer-stop]");
    await back(true);
    expect(dialog()).toBeNull();
    clock += 1_000;
    await click("[data-customer-keys-replace]");
    await sure("north");
    await back(true);
    expect($("[data-customer-keys]")).not.toBeNull();
  });
});

it("asks the server again when the first try didn't reach it", async () => {
  vi.mocked(fetch).mockImplementationOnce(async () => { throw new TypeError("offline"); });
  await open();
  expect($("[data-settings-block=customers]")).toBeNull();
  await act(async () => document.querySelector("button")!.click());
  await settle();
  expect($('[data-customer="north"]')).not.toBeNull();
});

describe("the keyboard, in the window of Settings itself", () => {
  const WIDE = 1_280, PHONE = 390;
  const harbour = (over: Partial<CustomerBot> = {}): Customer => ({ id: "harbour", bots: [bot("alma", over)] });
  const openWindow = async (width: number, next: CustomersView) => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? 0), addEventListener() {}, removeEventListener() {} }) as never);
    await open(next, 1, createElement(SettingsModal));
  };
  /** Enter on what has the focus, or on `selector` once Tab got there. */
  const enter = async (selector: string) => { $(selector)!.focus(); await click(selector); };
  const at = (selector: string) => { expect(document.activeElement?.outerHTML.slice(0, 160)).toBe($(selector)!.outerHTML.slice(0, 160)); };
  const says = (next: CustomersView, keys: PlatformKeys[] = []) => { answers["/api/customers/change"] = () => { view = next; return { body: { view: next, keys, failed: [] } }; }; };
  beforeAll(() => preloadSettingsPage("customers"));

  it("goes to the way back when a customer opens, and to its row again when it closes", async () => {
    await openWindow(WIDE, shown({ customers: [north(), harbour()] }));
    await enter('[data-customer="harbour"]');
    at("[data-settings-sub-back]");
    await enter("[data-settings-sub-back]");
    at('[data-customer="harbour"]');
  });

  it("is on the phone's own way back in both", async () => {
    await openWindow(PHONE, shown({ customers: [north(), harbour()] }));
    await enter('[data-customer="harbour"]');
    at("[data-settings-back]");
    expect($("[data-settings-back]")!.parentElement!.className, "a long ID beside it gives way, not its label").toContain("grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_");
    await enter("[data-settings-back]");
    expect($("[data-customer-stop]")).toBeNull();
    at("[data-settings-back]");
  });

  it("goes on at Turn on after a stop, and at Stop after turning on, also once new keys were shown", async () => {
    const off = shown({ customers: [north(), harbour({ state: "off", paused: true })] }), on = shown({ customers: [north(), harbour()] });
    await openWindow(WIDE, on);
    await enter('[data-customer="harbour"]');
    says(off);
    await enter("[data-customer-stop]");
    at("[data-customer-typed]");
    await sure("harbour");
    at("[data-customer-start]");
    says(on, [keysOf("harbour", "alma")]);
    await enter("[data-customer-start]");
    await sure("harbour");
    at("[data-keys-download]");
    await click("[data-keys-copy]");
    await click("[data-keys-done]");
    at("[data-customer-stop]");
  });

  it("goes to the first customer after a removal, and to what is left to press after the last one", async () => {
    await openWindow(WIDE, shown({ customers: [north(), harbour()] }));
    await enter('[data-customer="harbour"]');
    says(shown());
    await enter("[data-customer-remove]");
    await sure("harbour");
    at('[data-customer="north"]');
    for (const [none, left] of [[shown({ used: 0, customers: [] }), "[data-add-customer-open]"], [{ shown: false }, "[data-customers-none] a"]] as const) {
      await openWindow(WIDE, shown());
      await enter('[data-customer="north"]');
      says(none);
      await enter("[data-customer-remove]");
      await sure("north");
      at(left);
    }
  });

  it("goes on where it can when a newer list no longer has what it was on, and stays where it is otherwise", async () => {
    const reads = async (next: CustomersView) => { view = next; await act(async () => { window.dispatchEvent(new Event("focus")); }); await settle(); };
    const off = { state: "off", paused: true } as const;
    for (const [width, wayBack] of [[WIDE, "[data-settings-sub-back]"], [PHONE, "[data-settings-back]"]] as const) {
      await openWindow(width, shown({ customers: [north(), harbour()] }));
      $('[data-customer="harbour"]')!.focus();
      await reads(shown({ customers: [north(), harbour({ answers: 9 })] }));
      at('[data-customer="harbour"]');
      expect(text()).toContain("9 answered");
      await reads(shown());
      at('[data-customer="north"]');
      await reads(shown({ customers: [north(), harbour()] }));
      at('[data-customer="north"]');
      await enter('[data-customer="harbour"]');
      $("[data-customer-stop]")!.focus();
      await reads(shown({ customers: [north(), harbour({ answers: 10 })] }));
      at("[data-customer-stop]");
      await reads(shown({ customers: [north(), harbour(off)] }));
      expect($("[data-customer-stop]")).toBeNull();
      at(wayBack);
    }
  });

  it("goes to the way back of a new customer once its keys are put away", async () => {
    await openWindow(WIDE, shown());
    await enter("[data-add-customer-open]");
    await type("[data-add-customer] input", "harbour");
    await type("[data-settings-field]:nth-child(2) input", "Alma");
    await submit("[data-add-customer]");
    at("[data-keys-download]");
    await click("[data-keys-copy]");
    await click("[data-keys-done]");
    at("[data-settings-sub-back]");
  });

  it("is in the field again after a refusal, where Escape closes the step", async () => {
    let answer!: (refusal: Response) => void;
    answers["/api/customers"] = answers["/api/customers/change"] = () => new Promise<Response>((resolve) => { answer = resolve; });
    const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    const refused = async (press: () => Promise<void>) => {
      await press();
      // A browser drops the focus from a field that is switched off; this DOM only from one that is gone.
      const gone = document.body.appendChild(document.createElement("button"));
      gone.focus();
      gone.remove();
      expect(document.activeElement).toBe(document.body);
      await act(async () => { answer(Response.json({ error: "busy", code: "changing" }, { status: 409 })); });
      await settle();
    };
    await openWindow(WIDE, shown());
    await enter("[data-add-customer-open]");
    await type("[data-add-customer] input", "harbour");
    await type("[data-settings-field]:nth-child(2) input", "Alma");
    await refused(() => submit("[data-add-customer]"));
    at("[data-add-customer] input");
    await escape();
    expect($("[data-add-customer]")).toBeNull();
    await enter('[data-customer="north"]');
    await enter("[data-customer-stop]");
    await refused(() => sure("north"));
    at("[data-customer-typed]");
    await escape();
    expect($("[data-customer-typed]")).toBeNull();
    at("[data-customer-stop]");
  });
});
