// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { initialState, StoreContext, type AppState } from "@/state/store";
import { setTeamPeople, type TeamPeople } from "@/state/team-people";

const opened = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: async (url: string) => { opened.push(url); } }));
const { TeamMenuActions } = await import("./InvitePeople");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const OLIVE = { email: "olive@acme.test", name: "Olive", role: "owner", you: true as const };
const config = { team: { id: "team-acme", name: "Acme", cloudPage: "https://cloud.example.test/cloud" } } as AppState["config"];

async function item(people: TeamPeople | null, state: Partial<AppState> = { config }) {
  setTeamPeople(people);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onClose = vi.fn(), dispatch = vi.fn();
  await act(async () => {
    root.render(createElement(StoreContext.Provider,
      { value: { state: { ...initialState, ...state } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
      createElement(TeamMenuActions, { itemClass: "row", onClose })));
  });
  return { host, dispatch, button: host.querySelector<HTMLButtonElement>("[data-plus-invite]"), onClose, unmount: () => act(async () => root.unmount()) };
}

afterEach(() => { setTeamPeople(null); opened.length = 0; });

it("is the ＋ menu's Invite people for a team's Owner and Admins, opening the team's People page on its invite box", async () => {
  const { button, onClose, unmount } = await item({ people: [OLIVE], me: OLIVE, admin: true, needsYou: [] });
  expect(button?.textContent).toBe("Invite people");
  expect(button?.getAttribute("role")).toBe("menuitem");
  await act(async () => { button!.click(); });
  expect(onClose).toHaveBeenCalledOnce();
  expect(opened).toEqual(["https://cloud.example.test/cloud/team/team-acme/people?do=invite"]);
  await unmount();
});

it("is not there for a member, off a team, or where no Cloud page runs the team", async () => {
  const member = { ...OLIVE, role: "member" };
  for (const [people, state] of [
    [{ people: [member], me: member, admin: false, needsYou: [] }, { config }],
    [null, { config: null }],
    [{ people: [OLIVE], me: OLIVE, admin: true, needsYou: [] }, { config: { team: { id: "team-acme", name: "Acme" } } as AppState["config"] }],
  ] as const) {
    const { button, unmount } = await item(people as TeamPeople | null, state);
    expect(button).toBeNull();
    await unmount();
  }
});

it("lets every teammate browse bots and only admins and owners manage the team", async () => {
  for (const role of ["owner", "admin", "member"]) {
    const me = { ...OLIVE, role };
    const admin = role !== "member";
    const { host, dispatch, unmount } = await item({ people: [me], me, admin, needsYou: [] });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-plus-bots]")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "showTeamBots" });
    const manage = host.querySelector<HTMLButtonElement>("[data-plus-manage]");
    expect(Boolean(manage)).toBe(admin);
    if (admin) {
      await act(async () => manage!.click());
      expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "people" });
    }
    await unmount();
  }
});
