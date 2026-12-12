// @vitest-environment happy-dom
// A member of a self-hosted server types their name in the profile card above, which saves through PUT /api/me: the
// field holds them to the same 60 characters that route does, counted the way the route counts them, and a save it
// refuses is shown rather than dropped.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: {} as Partial<ConfigStatus>, dispatch: vi.fn(), api: vi.fn(), saveTeamProfile: vi.fn(), serverFetch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/own-profile", () => ({ saveTeamProfile: fixture.saveTeamProfile }));
vi.mock("@/lib/relay-server", () => ({ serverFetch: fixture.serverFetch }));
vi.mock("./AboutMeSettings", () => ({ AboutMeSettings: () => null }));

const { ProfileFields } = await import("./ProfileSettings");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.saveTeamProfile.mockReset();
  fixture.serverFetch.mockReset();
  fixture.serverFetch.mockRejectedValue(new Error("refused"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const field = () => host.querySelector<HTMLInputElement>("#profile-name")!;
const blur = async () => {
  await act(async () => { field().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await act(async () => { await Promise.resolve(); });
};

// React keeps its own record of the value it last rendered, so a plain `input.value = ...` makes it see no change and
// skip onChange. The prototype setter writes past that record, which is what a real keystroke does.
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const type = async (text: string) => {
  await act(async () => {
    const input = field();
    nativeValue.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("a self-hosted member's name in the profile card", () => {
  it("holds the name to 60 characters and shows a refused save", async () => {
    fixture.config = { profile: { name: "Jo", email: "jo@example.invalid" }, ownProfile: true };
    fixture.saveTeamProfile.mockRejectedValue(new Error("Your name is at most 60 characters"));
    await act(async () => root.render(createElement(ProfileFields)));
    await type("x".repeat(70));
    expect(field().value).toBe("x".repeat(60));
    await blur();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("That didn't save. Use 1 to 60 characters.");
  });

  it("counts an emoji name the way the route does, so 60 of them are kept whole", async () => {
    // The route counts code points (cleanDisplayName); maxLength counts UTF-16 units, which would cut these at 30.
    fixture.config = { profile: { name: "Jo", email: "jo@example.invalid" }, ownProfile: true };
    await act(async () => root.render(createElement(ProfileFields)));
    expect(field().maxLength, "no maxLength for a member: it would count an emoji twice").toBe(-1);
    await type("\u{1F41D}".repeat(60));
    expect([...field().value].length).toBe(60);
    await type("\u{1F41D}".repeat(61));
    expect([...field().value].length, "and one more is trimmed by code point").toBe(60);
  });

  it("clears the message when the next save is taken", async () => {
    fixture.config = { profile: { name: "Jo", email: "jo@example.invalid" }, ownProfile: true };
    fixture.saveTeamProfile.mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValueOnce({ name: "Jo", email: "jo@example.invalid" });
    await act(async () => root.render(createElement(ProfileFields)));
    await blur();
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    await blur();
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "profileSaved", profile: { name: "Jo", email: "jo@example.invalid" } });
  });

  it("leaves a team's own field and the owner's as they were: no limit here, and no message", async () => {
    for (const config of [{ profile: { name: "Jo", email: "jo@example.invalid" }, team: { id: "t", name: "Acme" } } as Partial<ConfigStatus>,
      { profile: { name: "The Owner", email: "boss@example.invalid" } } as Partial<ConfigStatus>]) {
      fixture.config = config;
      fixture.saveTeamProfile.mockRejectedValue(new Error("refused"));
      const own = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => own.render(createElement(ProfileFields)));
      act(() => own.unmount());
    }
    fixture.config = { profile: { name: "The Owner", email: "boss@example.invalid" } };
    await act(async () => root.render(createElement(ProfileFields)));
    expect(field().maxLength, "no limit on the owner's own name").toBe(-1);
    await type("x".repeat(70));
    expect(field().value, "the owner's name is not trimmed here").toBe("x".repeat(70));
    await blur();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });
});
