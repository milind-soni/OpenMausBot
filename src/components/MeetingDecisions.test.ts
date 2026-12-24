import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPlanView } from "@/lib/cloud-plan";
import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as unknown, plan: null as unknown, ended: "meeting-thread" as string | null, dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/meeting", () => ({ endedMeetingThread: () => fixture.ended }));
vi.mock("./ProIntroduction", () => ({ useCloudPlan: () => fixture.plan }));

type Meetings = NonNullable<NonNullable<ConfigStatus["decider"]>["meetings"]>;
type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => isValidElement(child) ? [child as Node, ...nodes((child as Node).props.children)] : []);
}
const given = (meetings: Meetings, view: CloudPlanView | null, tier?: string) => {
  fixture.config = { decider: { provider: "jev", configured: false, enabled: false, jobs: { roomRouting: true }, meetings } };
  fixture.plan = view && { view, account: { entitlement: { plan: "pro", status: "active", expiresAt: null, version: 1, tier } } };
};
const PRO: CloudPlanView = { kind: "paid", label: "Pro", checking: false };

let stored: Map<string, string>;
let modules: typeof import("./MeetingDecisions");
beforeEach(async () => {
  stored = new Map();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } });
  fixture.dispatch.mockReset();
  fixture.ended = "meeting-thread";
  vi.resetModules();
  modules = await import("./MeetingDecisions");
});
afterEach(() => { vi.unstubAllGlobals(); });

const row = () => renderToStaticMarkup(createElement(modules.MeetingDecisionsRow, { busy: false, onChange: () => {} }));
function tip(threadId = "meeting-thread") {
  let tree: ReactNode = null;
  const Tip = modules.MeetingJevTip;
  function Capture() { tree = Tip({ threadId }); return tree; }
  const html = renderToStaticMarkup(createElement(Capture));
  const buttons = nodes(tree).filter((node) => node.type === "button");
  return { html, press: (label: string) => (buttons.find((node) => node.props.children === label)!.props.onClick as () => void)() };
}

describe("the meeting row in Settings", () => {
  it("lets a Pro member switch it on with no key", () => {
    given({ by: "plan", enabled: false }, PRO, "pro");
    const html = row();
    expect(html).toContain("Included with your Cloud plan. No key needed.");
    expect(html).not.toMatch(/disabled=""|Add key|Compare plans/);
  });

  it("offers a key, the plans and a sign-in to someone with neither, with the switch off", () => {
    given({ enabled: false }, { kind: "signed-out" });
    const html = row();
    expect(html).toContain("Use your own Jev key, or get MausBot Cloud Pro or Max. Meetings work without it.");
    expect(html).toContain('disabled=""');
    for (const label of ["Add key", "Compare plans", "Sign in to your Cloud plan"]) expect(html).toContain(label);
  });
});

describe("the tip after a meeting", () => {
  it("tells a person with neither what their two choices are, once", () => {
    given({ enabled: false }, { kind: "free" });
    const shown = tip();
    expect(shown.html).toContain("Jev can pick who answers when the meeting&#x27;s own AI can&#x27;t.");
    expect(shown.html).toContain("Use your own Jev key, or get MausBot Cloud Pro or Max.");
    shown.press("Set up");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "meetingDecisions" });
    expect(tip().html).toBe("");
  });

  it("tells a Pro member it is included, and Not now ends it", () => {
    given({ by: "plan", enabled: false }, PRO, "pro");
    const shown = tip();
    expect(shown.html).toContain("Included with your Cloud plan. No key needed.");
    shown.press("Not now");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(tip().html).toBe("");
  });

  it("stays away from other threads, while it is on, while a plan connects and once a person switched it off", () => {
    given({ by: "plan", enabled: false }, PRO, "pro");
    expect(tip("another-thread").html).toBe("");
    given({ by: "plan", enabled: true }, PRO, "pro");
    expect(tip().html).toBe("");
    given({ enabled: false }, PRO, "pro");
    expect(tip().html).toBe("");
    given({ by: "key", enabled: false }, null);
    expect(tip().html).toBe("");
  });
});
