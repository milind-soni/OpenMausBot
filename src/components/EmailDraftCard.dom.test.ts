// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { followKeptDrafts, forgetKeptDrafts, keptDraft } from "@/lib/kept-drafts";
import { publishLiveFrame } from "@/lib/live-events";
import type { Message } from "@/state/store";
import { menuOptions, openSelect, pickOption, selectBehind } from "../testing/select";

const posted = vi.hoisted(() => [] as Array<{ path: string; body: unknown }>);
/** What a press waits for before the server answers. */
const answered = vi.hoisted(() => ({ when: Promise.resolve(), fail: undefined as Error | undefined }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: async (path: string, init?: { body?: string }) => { posted.push({ path, body: JSON.parse(init?.body ?? "null") }); await answered.when; if (answered.fail) throw answered.fail; return { ok: true }; },
}));

const draft: Message = {
  id: "card-1", role: "bot", kind: "text", at: 1, text: "Draft saved in Gmail",
  emailDraft: { app: "gmail", draftId: "r-123", botId: "b1", to: ["ana@example.com"], cc: ["cy@example.com"], bcc: [], subject: "Launch", body: "Ready to go.", url: "https://mail.google.com/mail/#drafts?compose=m-1" },
};

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  posted.length = 0;
  forgetKeptDrafts();
  answered.when = Promise.resolve();
  answered.fail = undefined;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function shown(message: Message = draft, viewOnly = false) {
  const { EmailDraftCard } = await import("./EmailDraftCard");
  await act(async () => { root.render(createElement(EmailDraftCard, { message, threadId: "t1", viewOnly })); });
}

const buttonNamed = (label: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === label);
const click = async (label: string) => { await act(async () => { buttonNamed(label)!.click(); }); };

function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  setter.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the Gmail draft card", () => {
  it("shows the draft with Send, Edit and Open in Gmail", async () => {
    await shown();
    const text = container.textContent ?? "";
    for (const part of ["Gmail draft", "ana@example.com", "cy@example.com", "Launch", "Ready to go."]) expect(text).toContain(part);
    expect([...container.querySelectorAll("button")].map((one) => one.textContent)).toEqual(["Send", "Edit", "Open in Gmail"]);
    expect(posted).toEqual([]);
  });

  it("sends the draft as the card shows it", async () => {
    await shown();
    await click("Send");
    expect(posted).toEqual([{ path: "/api/email-draft", body: { threadId: "t1", messageId: "card-1", action: "send", draftId: "r-123", base: {
      to: ["ana@example.com"], cc: ["cy@example.com"], bcc: [], subject: "Launch", body: "Ready to go.",
    } } }]);
  });

  it("shows the sent state once the message carries it", async () => {
    await shown();
    await click("Send");
    expect(container.textContent).toContain("Ready to go.");
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } });
    expect(container.textContent).not.toContain("Ready to go.");
    expect(container.textContent).toContain("Sent from Gmail");
    expect(buttonNamed("Send")).toBeUndefined();
    expect(buttonNamed("Edit")).toBeUndefined();
  });

  it("folds a sent copy and reopens its read-only details without sending", async () => {
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } }, true);
    const toggle = container.querySelector("button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("ana@example.com");
    for (const part of ["cy@example.com", "Launch", "Ready to go."]) expect(container.textContent).not.toContain(part);
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    for (const part of ["cy@example.com", "Launch", "Ready to go."]) expect(container.textContent).toContain(part);
    expect(container.querySelectorAll("button")).toHaveLength(1);
    await act(async () => { toggle.click(); });
    expect(container.textContent).not.toContain("Ready to go.");
    expect(posted).toEqual([]);
  });

  it("offers no Send for an HTML draft, whose body the card cannot compare with Gmail's", async () => {
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, html: true, body: "<p>Hello Ana</p>" } });
    expect(buttonNamed("Send")).toBeUndefined();
    expect(buttonNamed("Edit")).toBeUndefined();
    expect(buttonNamed("Open in Gmail")).toBeDefined();
  });

  it("keeps the card usable when Send fails, with the refusal inline", async () => {
    const { ApiError } = await import("@/state/store");
    answered.fail = new ApiError("Gmail refused: busy", 502, { error: "Gmail refused: busy" });
    await shown();
    await click("Send");
    expect(container.querySelector("[role=alert]")?.textContent).toBe("Gmail refused: busy");
    expect(buttonNamed("Send")).toBeDefined();
    expect((buttonNamed("Send") as HTMLButtonElement).disabled).toBe(false);
    expect(container.textContent).toContain("Ready to go.");
  });

  it("disables Send while the request runs", async () => {
    let answer!: () => void;
    answered.when = new Promise((resolve) => { answer = resolve; });
    await shown();
    buttonNamed("Send")!.focus();
    await click("Send");
    const sending = buttonNamed("Sending…") as HTMLButtonElement;
    expect(sending).toBeDefined();
    // Not disabled: that would take the keyboard away.
    expect([sending.disabled, sending.getAttribute("aria-disabled"), document.activeElement === sending]).toEqual([false, "true", true]);
    await act(async () => { sending.click(); });
    expect(posted).toHaveLength(1);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("Sending…");
    expect((buttonNamed("Edit") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { answer(); });
    expect((buttonNamed("Send") as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the keyboard in the card after Send, and says that it is sent only to who sent it", async () => {
    const sent = { ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } };
    await shown(sent);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("");
    await shown();
    buttonNamed("Send")!.focus();
    await click("Send");
    await shown(sent);
    expect([document.activeElement?.getAttribute("aria-expanded"), container.querySelector('[role="status"]')!.textContent]).toEqual(["false", "Sent from Gmail"]);
  });

  it("saves an edit with each address on its own", async () => {
    await shown();
    await click("Edit");
    const [to, , , subject] = [...container.querySelectorAll("input")];
    await act(async () => { type(to!, "ana@example.com, ben@example.com"); type(subject!, "Launch (final)"); });
    await click("Save");
    expect(posted).toEqual([{ path: "/api/email-draft", body: { threadId: "t1", messageId: "card-1", action: "save", base: {
      to: ["ana@example.com"], cc: ["cy@example.com"], bcc: [], subject: "Launch", body: "Ready to go.",
    }, draft: {
      to: ["ana@example.com", "ben@example.com"], cc: ["cy@example.com"], bcc: [], subject: "Launch (final)", body: "Ready to go.",
    } } }]);
  });

  it("offers no Edit or Send once sent, or in a room's view-only copy", async () => {
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } });
    expect(container.textContent).toContain("Sent from Gmail");
    expect(buttonNamed("Edit")).toBeUndefined();
    expect(buttonNamed("Send")).toBeUndefined();
    await shown(draft, true);
    expect(container.textContent).toContain("Ready to go.");
    expect(buttonNamed("Edit")).toBeUndefined();
    expect(buttonNamed("Send")).toBeUndefined();
    expect(buttonNamed("Open in Gmail")).toBeDefined();
  });

  it("shows an HTML body as its text, never its markup", async () => {
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, html: true, body: "<p>Hello <b>Ana</b></p><script>x()</script>" } });
    expect(container.textContent).toContain("Hello Ana");
    expect(container.innerHTML).not.toContain("<b>");
  });

  it("keeps an HTML body's lines and paragraphs", async () => {
    const { draftBodyText } = await import("./EmailDraftCard");
    expect(draftBodyText({ html: true, body: "<p>Hello</p>\n  <p>Ana<br>Ready?</p><ul><li>One</li><li>Two</li></ul>" })).toBe("Hello\n\nAna\nReady?\n\nOne\nTwo");
    expect(draftBodyText({ html: true, body: "<div>Hello<p>Ana</p></div>" })).toBe("Hello\n\nAna");
    expect(draftBodyText({ body: "Plain\n  text" })).toBe("Plain\n  text");
  });

  it("drops the editor when the draft is sent meanwhile", async () => {
    await shown();
    await click("Edit");
    expect(container.querySelectorAll("input")).toHaveLength(4);
    await shown({ ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } });
    expect(container.querySelectorAll("input, textarea")).toHaveLength(0);
    expect(buttonNamed("Save")).toBeUndefined();
    expect(container.textContent).not.toContain("Ready to go.");
    expect(container.textContent).toContain("Sent from Gmail");
  });

  it("locks the fields while Save runs, so nothing typed then is lost", async () => {
    let answer!: () => void;
    answered.when = new Promise((resolve) => { answer = resolve; });
    await shown();
    await click("Edit");
    await click("Save");
    const fields = [...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")];
    expect(fields).toHaveLength(5);
    expect(fields.every((field) => field.disabled)).toBe(true);
    await act(async () => { answer(); });
    expect(container.querySelectorAll("input, textarea")).toHaveLength(0);
  });

  it("closes the editor when the draft changed in Gmail, so the next edit starts from what Gmail holds", async () => {
    const { ApiError } = await import("@/state/store");
    const changed = "This draft changed in Gmail since you started editing, so nothing was saved. The card now shows the latest version: edit it again.";
    answered.fail = new ApiError(changed, 409, { error: changed, errorKey: "serverError.emailDraft.changed" });
    await shown();
    await click("Edit");
    await click("Save");
    expect(container.querySelectorAll("input, textarea")).toHaveLength(0);
    expect(container.querySelector("[role=alert]")?.textContent).toBe(changed);
    // Any other refusal keeps what was typed.
    answered.fail = new ApiError("Gmail refused: busy", 502, { error: "Gmail refused: busy" });
    await click("Edit");
    await click("Save");
    expect(container.querySelectorAll("input")).toHaveLength(4);
  });

  const base = { to: ["ana@example.com"], cc: ["cy@example.com"], bcc: [], subject: "Launch", body: "Ready to go." };
  const withFrom = (from: NonNullable<Message["emailDraft"]>["from"], more: Partial<NonNullable<Message["emailDraft"]>> = {}): Message => ({ ...draft, emailDraft: { ...draft.emailDraft!, account: "ca_work", from, ...more } });
  const WORK = "me@work.com", others = [{ account: "ca_home", name: "me@home.com" }];
  const trigger = () => container.querySelector<HTMLButtonElement>("[data-select-trigger]");

  it("says where it goes from only where there is a choice of accounts, and lets the person change it", async () => {
    await shown();
    expect(container.textContent).not.toContain("From");
    await shown(withFrom({ account: "ca_work", name: WORK, others }));
    expect(container.textContent).toContain("From");
    expect(trigger()!.getAttribute("aria-label")).toContain("From");
    await openSelect(trigger()!);
    expect(menuOptions().map((one) => one.textContent)).toEqual([WORK, "me@home.com"]);
    await pickOption(trigger()!, "ca_home");
    expect(posted).toEqual([{ path: "/api/email-draft", body: { threadId: "t1", messageId: "card-1", action: "from", account: "ca_home", base, draft: base } }]);
  });

  it("does not say Sending while the draft moves, and waits", async () => {
    let open!: () => void;
    answered.when = new Promise((done) => { open = done; });
    await shown(withFrom({ account: "ca_work", name: WORK, others }));
    trigger()!.focus();
    await pickOption(trigger()!, "ca_home");
    expect([buttonNamed("Send")!.getAttribute("aria-disabled"), buttonNamed("Edit")!.disabled, buttonNamed("Sending…"), document.activeElement === trigger()]).toEqual(["true", true, undefined, true]);
    await pickOption(trigger()!, "ca_home");
    expect(posted).toHaveLength(1);
    await act(async () => { open(); });
    expect([buttonNamed("Send")!.getAttribute("aria-disabled"), document.activeElement === trigger()]).toEqual([null, true]);
  });

  it("takes what the person is editing along, and keeps the editor open when it did not move", async () => {
    await shown(withFrom({ account: "ca_work", name: WORK, others }));
    await click("Edit");
    await act(async () => { type(container.querySelectorAll<HTMLInputElement>("form input")[3]!, "Launch day"); });
    answered.fail = new Error("The draft could not be moved.");
    await pickOption(trigger()!, "ca_home");
    expect(posted[0]!.body).toMatchObject({ action: "from", base, draft: { ...base, subject: "Launch day" } });
    expect(container.querySelector("[role=alert]")!.textContent).toBe("The draft could not be moved.");
    expect(container.querySelectorAll<HTMLInputElement>("form input")[3]!.value).toBe("Launch day");
    answered.fail = undefined;
    await pickOption(trigger()!, "ca_home");
    expect(container.querySelector("form")).toBeNull();
  });

  it.each([
    ["an answer", withFrom({ account: "ca_work", name: WORK, reply: true }), false],
    ["an HTML draft", withFrom({ account: "ca_work", name: WORK, others }, { html: true }), false],
    ["a draft with no other account", withFrom({ account: "ca_work", name: WORK, others: [] }), false],
    ["a view-only copy", withFrom({ account: "ca_work", name: WORK, others }), true],
  ])("only names the address of %s", async (_what, message, viewOnly) => {
    await shown(message, viewOnly);
    expect(container.textContent).toContain(WORK);
    expect(selectBehind(container.firstElementChild)).toBeNull();
  });

  it("shows the account it is in, also when the bot named it another way", async () => {
    await shown(withFrom({ account: "ca_work", name: WORK, others }, { account: "Work" }));
    expect(selectBehind(container.firstElementChild)!.value).toBe("ca_work");
  });

  it("says in which accounts an old draft or a copy may still be", async () => {
    await shown(withFrom({ account: "ca_home", name: "me@home.com", others: [], left: [WORK, "me@old.com"], copy: ["me@office.com"] }));
    for (const line of [`The old draft is still in ${WORK}.`, "The old draft is still in me@old.com.", "A copy may also be in me@office.com."]) expect(container.textContent).toContain(line);
  });

  describe("an edit that is not saved", () => {
    const body = () => container.querySelector("textarea")?.value;
    const write = (text: string) => act(async () => type(container.querySelector("textarea")!, text));
    const leave = () => act(async () => root.render(null));
    const rewritten: Message = { ...draft, emailDraft: { ...draft.emailDraft!, body: "The bot's new words." } };
    const edit = async (text = "My own words.") => { await shown(); await click("Edit"); await write(text); };

    it("is open as it was after a look at another chat", async () => {
      await edit(); await leave(); await shown();
      expect(body()).toBe("My own words.");
      expect(document.activeElement).toBe(document.body);
      expect(posted).toEqual([]);
      await click("Cancel"); await leave(); await shown();
      expect(body()).toBeUndefined();
    });

    it("waits behind a button when the bot wrote the draft anew, and then saves over the new one", async () => {
      await edit(); await leave(); await shown(rewritten);
      expect(body()).toBeUndefined();
      expect(container.textContent).toContain("The bot's new words.");
      await leave(); await shown(rewritten);
      await click("Open my unsaved version");
      expect(body()).toBe("My own words.");
      await click("Save");
      expect(posted).toEqual([{ path: "/api/email-draft", body: { threadId: "t1", messageId: "card-1", action: "save", base: { ...base, body: "The bot's new words." }, draft: { ...base, body: "My own words." } } }]);
      await leave(); await shown(rewritten);
      expect(buttonNamed("Open my unsaved version")).toBeUndefined();
    });

    it("is not lost when Save finds the draft changed in Gmail", async () => {
      const { ApiError } = await import("@/state/store");
      answered.fail = new ApiError("changed", 409, { error: "changed", errorKey: "serverError.emailDraft.changed" });
      await edit(); await click("Save"); await shown(rewritten);
      expect(container.textContent).toContain("The bot's new words.");
      await click("Open my unsaved version");
      expect(body()).toBe("My own words.");
    });

    it("stays when Save fails in another chat, and is forgotten when it works there", async () => {
      let answer = () => {};
      answered.when = new Promise((done) => { answer = done; });
      answered.fail = new Error("The server is not reachable.");
      await edit(); await click("Save"); await leave();
      await act(async () => answer());
      await shown();
      expect(body()).toBe("My own words.");
      answered.fail = undefined;
      answered.when = new Promise((done) => { answer = done; });
      await click("Save"); await leave();
      await act(async () => answer());
      await shown();
      expect(body()).toBeUndefined();
    });

    it.each(["away", "back on the card"])("keeps newer words when a slow save of older ones ends while the person is %s", async (where) => {
      let answer = () => {};
      answered.when = new Promise((done) => { answer = done; });
      const saved: Message = { ...draft, emailDraft: { ...draft.emailDraft!, body: "My own words." } };
      await edit(); await click("Save"); await leave();
      await shown(); await write("My newer words.");
      if (where === "away") await leave();
      await act(async () => answer());
      if (where !== "away") {
        await shown(saved);
        expect(body()).toBe("My newer words.");
        await leave();
      }
      await shown(saved);
      await click("Open my unsaved version");
      expect(body()).toBe("My newer words.");
    });

    it("is still offered after Edit was opened and nothing typed, also when that Save finds the draft changed", async () => {
      const { ApiError } = await import("@/state/store");
      await edit(); await leave(); await shown(rewritten);
      await click("Edit"); await leave(); await shown(rewritten);
      answered.fail = new ApiError("changed", 409, { error: "changed", errorKey: "serverError.emailDraft.changed" });
      await click("Edit"); await click("Save");
      await click("Open my unsaved version");
      expect(body()).toBe("My own words.");
    });

    it("is still offered when something else typed is cancelled, and no longer when it is cancelled itself", async () => {
      await edit(); await leave(); await shown(rewritten);
      await click("Edit"); await write("x"); await click("Cancel"); await leave(); await shown(rewritten);
      await click("Open my unsaved version");
      expect(body()).toBe("My own words.");
      await click("Cancel"); await leave(); await shown(rewritten);
      expect(buttonNamed("Open my unsaved version")).toBeUndefined();
    });

    it("is not offered when the draft says the same by now", async () => {
      await edit(); await leave(); await shown(rewritten);
      expect(buttonNamed("Open my unsaved version")).toBeDefined();
      await shown({ ...draft, emailDraft: { ...draft.emailDraft!, body: "My own words." } });
      expect(buttonNamed("Open my unsaved version")).toBeUndefined();
    });

    it("is offered no longer once a fresh edit is saved", async () => {
      await edit(); await leave(); await shown(rewritten);
      await click("Edit"); await write("A fresh edit."); await click("Save");
      const saved: Message = { ...draft, emailDraft: { ...draft.emailDraft!, body: "A fresh edit." } };
      await shown(saved);
      expect(buttonNamed("Open my unsaved version")).toBeUndefined();
      await leave(); await shown(saved);
      expect(buttonNamed("Open my unsaved version")).toBeUndefined();
    });

    it("is forgotten once the draft is sent from elsewhere, and never kept with a key in it", async () => {
      const stop = followKeptDrafts();
      const spot = { threadId: "t1", id: "card-1", part: "mail" } as const;
      await edit(); await leave();
      expect(keptDraft(spot)).toBeDefined();
      publishLiveFrame({ kind: "message.patch", threadId: "t1", message: { ...draft, emailDraft: { ...draft.emailDraft!, sentAt: 5 } } } as never);
      expect(keptDraft(spot)).toBeUndefined();
      await edit("The key is ghp_abcdefghijklmnopqrstuvwxyz0123456789"); await leave();
      expect(keptDraft(spot)).toBeUndefined();
      stop();
    });
  });
});
