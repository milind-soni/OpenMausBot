import { describe, expect, it } from "vitest";

import englishCatalog from "../src/locales/en.json" with { type: "json" };
import {
  browserIsThePlace,
  browserMissingNote,
  chosenPin,
  cloudPlaceRefusal,
  computerSelectionPrompt,
  computerSkippedNote,
  computerToolsRefusal,
  handoffUsesOwnCloud,
  failedOnHostPath,
  isHandedWork,
  namesHostPath,
  openBrowserBeside,
  ownCloudStateWithin,
  parseSurface,
  pinSource,
  placeUnavailable,
  resolveSurface,
  surfaceOfComputerKind,
  surfacePrompt,
  thisComputerSwitch,
  whereWorksControl,
} from "./surface.ts";

describe("browserIsThePlace", () => {
  it("is true only where the conversation works on the built-in browser", () => {
    expect(browserIsThePlace(resolveSurface({ destination: "browser", browserOn: true }))).toBe(true);
    expect(browserIsThePlace(resolveSurface({ destination: undefined, pinnedSurface: "browser", browserOn: true }))).toBe(true);
    expect(browserIsThePlace(resolveSurface({ destination: undefined, browserOn: true }))).toBe(false);
    expect(browserIsThePlace(resolveSurface({ destination: "browser", browserOn: false }))).toBe(false);
    expect(browserIsThePlace(resolveSurface({ destination: "local", browserOn: true }))).toBe(false);
    expect(browserIsThePlace(resolveSurface({ destination: "off", browserOn: true }))).toBe(false);
  });
});

describe("isHandedWork", () => {
  it("counts only work another bot handed over: not a person's own resumed root, not a consult", () => {
    expect(isHandedWork({ parentId: "root-1", mode: "work" })).toBe(true);
    expect(isHandedWork({ mode: "work" })).toBe(false);
    expect(isHandedWork({ parentId: "root-1", mode: "consult" })).toBe(false);
    expect(isHandedWork(undefined)).toBe(false);
  });
});

describe("ownCloudStateWithin", () => {
  it("answers with the cloud computer's state, and marks a failed or slow lookup as unavailable", async () => {
    await expect(ownCloudStateWithin(Promise.resolve({ box: { state: "stopped" } }))).resolves.toEqual({ state: "stopped", unavailable: false });
    await expect(ownCloudStateWithin(Promise.resolve({ box: null }))).resolves.toEqual({ state: undefined, unavailable: false });
    await expect(ownCloudStateWithin(Promise.reject(new Error("Boat is down")))).resolves.toEqual({ state: undefined, unavailable: true });
    const started = Date.now();
    await expect(ownCloudStateWithin(new Promise(() => {}), 20)).resolves.toEqual({ state: undefined, unavailable: true });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("handoffUsesOwnCloud", () => {
  const auto = resolveSurface({ destination: undefined, browserOn: true });
  it("runs handed-off work on Auto on the receiving bot's own cloud computer, awake or asleep", () => {
    expect(handoffUsesOwnCloud({ plan: auto, handoffWork: true, ownCloudState: "running" })).toBe(true);
    expect(handoffUsesOwnCloud({ plan: auto, handoffWork: true, ownCloudState: "archived" })).toBe(true);
  });
  it("never creates one, and leaves a person's own turns and consults alone", () => {
    expect(handoffUsesOwnCloud({ plan: auto, handoffWork: true, ownCloudState: null })).toBe(false);
    expect(handoffUsesOwnCloud({ plan: auto, handoffWork: true, ownCloudState: undefined })).toBe(false);
    expect(handoffUsesOwnCloud({ plan: auto, handoffWork: false, ownCloudState: "running" })).toBe(false);
  });
  it("keeps Works on and a pin as they are", () => {
    for (const plan of [
      resolveSurface({ destination: "browser", browserOn: true }),
      resolveSurface({ destination: "local", browserOn: true }),
      resolveSurface({ destination: "off", browserOn: true }),
      resolveSurface({ destination: undefined, pinnedSurface: "browser", browserOn: true }),
      resolveSurface({ destination: undefined, pinnedSurface: "vm", browserOn: true }),
    ]) expect(handoffUsesOwnCloud({ plan, handoffWork: true, ownCloudState: "running" })).toBe(false);
  });
});

describe("openBrowserBeside", () => {
  it("leaves out a browser that fails beside a computer, so the turn goes on with the computer", async () => {
    const skipped: unknown[] = [];
    const failing = () => Promise.reject(new Error("Could not safely prepare saved browser logins."));
    for (const computer of ["cloud", "vm", "local"] as const) {
      await expect(openBrowserBeside(failing, computer, (error) => skipped.push(error))).resolves.toBeNull();
    }
    expect(skipped).toHaveLength(3);
  });

  it("keeps the failure where the browser is the only place, and opens it as usual otherwise", async () => {
    const skipped: unknown[] = [];
    await expect(openBrowserBeside(() => Promise.reject(new Error("no browser")), null, (error) => skipped.push(error))).rejects.toThrow("no browser");
    await expect(openBrowserBeside(() => Promise.resolve({ session: "s" }), "cloud", (error) => skipped.push(error))).resolves.toEqual({ session: "s" });
    await expect(openBrowserBeside(() => Promise.resolve(null), null, (error) => skipped.push(error))).resolves.toBeNull();
    expect(skipped).toEqual([]);
  });
});

describe("pinSource", () => {
  it("counts a turn's own pin to the place Works on names as Works on, so This computer is not asked for again", () => {
    expect(pinSource("local", { surfaceSource: "auto" }, "local")).toBe("works-on");
    expect(pinSource("local", { surfaceSource: "auto" }, undefined)).toBe("auto-pin");
    expect(pinSource("local", { surfaceSource: "auto" }, "vm")).toBe("auto-pin");
    expect(pinSource("local", { surfaceSource: "user" }, "local")).toBe("pin");
    expect(pinSource("local", {}, undefined)).toBe("pin");
    expect(pinSource("local", undefined, "cloud")).toBe("pin");
  });
});

describe("chosenPin", () => {
  // The browser's tools are loaded up front where the browser is the chosen place: decided on that alone, the turn that
  // pinned the browser on its own hands the next turn the browser exactly as it was handed itself.
  const preloads = (destination: "browser" | undefined, task?: { surface?: "browser" | "local"; surfaceSource?: "user" | "auto" }) =>
    browserIsThePlace(resolveSurface({ destination, pinnedSurface: chosenPin(task), browserOn: true }));

  it("leaves out a pin a turn made on its own, and keeps the person's", () => {
    expect(chosenPin(undefined)).toBeUndefined();
    expect(chosenPin({ surface: "browser", surfaceSource: "auto" })).toBeNull();
    expect(chosenPin({ surface: "browser", surfaceSource: "user" })).toBe("browser");
    expect(chosenPin({ surface: "local" })).toBe("local");
  });

  it("hands an Auto conversation's browser the same way before and after a turn pinned it", () => {
    expect(preloads(undefined)).toBe(false);
    expect(preloads(undefined, { surface: "browser", surfaceSource: "auto" })).toBe(false);
    expect(preloads("browser")).toBe(true);
    expect(preloads("browser", { surface: "browser", surfaceSource: "auto" })).toBe(true);
    expect(preloads(undefined, { surface: "browser", surfaceSource: "user" })).toBe(true);
  });
});

describe("resolveSurface", () => {
  it("browser destination mounts only the built-in browser", () => {
    expect(resolveSurface({ destination: "browser", browserOn: true })).toEqual({
      computer: "off",
      browser: true,
      pinned: null,
      note: "",
    });
  });

  it("browser destination with the browser switched off mounts nothing and says so", () => {
    const plan = resolveSurface({ destination: "browser", browserOn: false });
    expect(plan.computer).toBe("off");
    expect(plan.browser).toBe(false);
    expect(plan.note).toMatch(/switched off in App Settings/);
    expect(plan.note).toMatch(/no browser and no computer/);
  });

  it("a computer destination mounts the built-in browser beside it, so one task can use both", () => {
    for (const destination of ["cloud", "vm", "local"] as const) {
      expect(resolveSurface({ destination, browserOn: true })).toEqual({ computer: destination, browser: true, pinned: null, note: "" });
      expect(resolveSurface({ destination, browserOn: false })).toMatchObject({ computer: destination, browser: false });
    }
  });

  it("a pinned computer keeps the built-in browser beside it, in a person's thread and a bot's", () => {
    for (const pinnedSurface of ["cloud", "vm", "local"] as const) {
      expect(resolveSurface({ destination: undefined, pinnedSurface, browserOn: true })).toEqual({ computer: pinnedSurface, browser: true, pinned: pinnedSurface, note: "" });
      expect(resolveSurface({ destination: "browser", pinnedSurface, browserOn: true })).toMatchObject({ computer: pinnedSurface, browser: true });
      expect(resolveSurface({ destination: undefined, pinnedSurface, browserOn: false })).toMatchObject({ computer: pinnedSurface, browser: false });
    }
  });

  it("a thread a bot opened is marked, and gets the same places as a person's", () => {
    for (const destination of ["cloud", "vm", "local"] as const) {
      expect(resolveSurface({ destination, browserOn: true, botOpened: true })).toEqual({ computer: destination, browser: true, pinned: null, note: "", botOpened: true });
      expect(resolveSurface({ destination, browserOn: false, botOpened: true })).toMatchObject({ computer: destination, browser: false });
    }
    expect(resolveSurface({ destination: undefined, pinnedSurface: "vm", browserOn: true, botOpened: true })).toMatchObject({ computer: "vm", browser: true, pinned: "vm" });
    expect(resolveSurface({ destination: undefined, browserOn: true, botOpened: true })).toMatchObject({ computer: undefined, browser: true, botOpened: true });
    expect(resolveSurface({ destination: "off", browserOn: true, botOpened: true })).toMatchObject({ computer: "off", browser: false });
  });

  it("Off mounts no computer and no browser, and says which setting did it", () => {
    const plan = resolveSurface({ destination: "off", browserOn: true });
    expect(plan).toMatchObject({ computer: "off", browser: false, pinned: null });
    expect(plan.note).toMatch(/"Works on" setting is Off/);
    expect(plan.note).toMatch(/no computer and no built-in browser/);
    expect(resolveSurface({ destination: "off", browserOn: false })).toEqual(plan);
    expect(surfacePrompt({ computer: null, browser: false }, { note: plan.note })).toBe(plan.note);
  });

  it("a Problems to look at turn that lost its computer is told why and that it has none", () => {
    const note = computerSkippedNote("The team's cloud computer is missing; explicitly create or retry it from the Team map.");
    expect(note).toMatch(/^ This turn answers a Team incidents report and your computer could not be prepared for it \(The team's cloud computer is missing; explicitly create or retry it from the Team map\), so no computer is mounted/);
    expect(note).toMatch(/never claim to have checked that computer yourself\.$/);
    expect(surfacePrompt({ computer: null, browser: false }, { note })).toBe(note);
    const withBrowser = surfacePrompt({ computer: null, browser: true }, { note });
    expect(withBrowser).toMatch(/^ Everything you do on screen happens in the built-in browser tab/);
    expect(withBrowser.endsWith(note)).toBe(true);
  });

  it("Off is the one setting a conversation pin cannot override", () => {
    expect(resolveSurface({ destination: "off", pinnedSurface: "browser", browserOn: true }))
      .toMatchObject({ computer: "off", browser: false, pinned: null });
    expect(resolveSurface({ destination: "off", pinnedSurface: "cloud", browserOn: true }))
      .toMatchObject({ computer: "off", browser: false, pinned: null });
  });

  it("a conversation pin wins over the bot's default, whatever that default is", () => {
    expect(resolveSurface({ destination: "cloud", pinnedSurface: "browser", browserOn: true }))
      .toEqual({ computer: "off", browser: true, pinned: "browser", note: "" });
    for (const destination of ["browser", undefined] as const) {
      for (const pin of ["cloud", "vm", "local"] as const) {
        expect(resolveSurface({ destination, pinnedSurface: pin, browserOn: true }))
          .toEqual({ computer: pin, browser: true, pinned: pin, note: "" });
      }
    }
  });

  it("keeps an unavailable browser pin instead of silently moving to another computer", () => {
    for (const destination of [undefined, "local", "vm", "cloud", "browser"] as const) {
      expect(resolveSurface({ destination, pinnedSurface: "browser", browserOn: false }))
        .toMatchObject({ computer: "off", browser: false, pinned: "browser",
          note: expect.stringMatching(/No computer is mounted instead/) });
    }
  });

  it("Auto without a pin leaves the computer to the dispatch and keeps the browser as its fallback", () => {
    expect(resolveSurface({ destination: undefined, browserOn: true })).toEqual({
      computer: undefined,
      browser: true,
      pinned: null,
      note: "",
    });
    expect(resolveSurface({ destination: undefined, browserOn: false })).toMatchObject({ computer: undefined, browser: false });
  });
});

describe("browserMissingNote", () => {
  const missing = { kind: "unavailable", reason: "agent-browser is not installed on this machine yet", installable: true } as const;

  it("says what the browser is missing, and leaves installing it to the person", () => {
    expect(browserMissingNote(missing)).toBe(" Your built-in browser is not installed. If a task needs it, first tell the person: Bot's screen → Browser → “Install the browser”.");
    expect(browserMissingNote({ ...missing, installing: true })).toContain("still being installed");
    const unsupported = browserMissingNote({ kind: "unavailable", reason: "agent-browser publishes no build for linux-riscv64", installable: false });
    expect(unsupported).toContain("not available here (agent-browser publishes no build for linux-riscv64)");
    expect(unsupported).not.toContain("Install the browser");
    expect(browserMissingNote({ kind: "engine" })).toBe("");
    expect(browserMissingNote({ kind: "engine" }, false, () => missing)).toBe(browserMissingNote(missing));
    expect(browserMissingNote(missing, true)).toBe("");
  });

  it("names the screen control as the app does", () => {
    expect(browserMissingNote(missing)).toContain(`“${englishCatalog["browser.panel.installEngine"]}”`);
  });

  it("is told only on a turn with no screen that can open a page", () => {
    const browserMissing = browserMissingNote(missing);
    for (const canSelect of [true, false]) {
      const text = surfacePrompt({ computer: null, browser: false }, { canSelect, browserMissing });
      expect(text).toBe(surfacePrompt({ computer: null, browser: false }, { canSelect }) + browserMissing);
    }
    for (const mounted of [{ computer: null, browser: true }, { computer: "vm", browser: false }, { computer: "local", browser: true }] as const) {
      expect(surfacePrompt(mounted, { browserMissing })).toBe(surfacePrompt(mounted));
    }
  });
});

describe("surfacePrompt", () => {
  it("names both surfaces and splits the work when both are mounted", () => {
    const text = surfacePrompt({ computer: "cloud", browser: true });
    expect(text).toMatch(/Two surfaces are mounted/);
    expect(text).toMatch(/Web tasks → the built-in browser/);
    expect(text).toMatch(/Desktop apps, files and shell → the cloud computer tools/);
    expect(text).not.toMatch(/Pick one surface for a task and stay on it/);
    expect(text).toContain("one task can use each for its own part (for example a website in the built-in browser and a desktop app or file on the computer) without asking anyone to switch");
    expect(text).toContain("keep any one website on one surface for the whole task");
    expect(text).toMatch(/say which surface — the Browser tab or the cloud computer/);
    expect(surfacePrompt({ computer: "local", browser: true })).toContain("one task can use each for its own part");
    expect(surfacePrompt({ computer: "cloud", browser: false })).not.toContain("one task can use each for its own part");
  });

  it("starts a new task on the computer where the bot already saw its site signed in, without a check that would start it", () => {
    for (const computer of ["vm", "cloud"] as const) {
      const text = surfacePrompt({ computer, browser: true });
      const label = computer === "vm" ? "the Local VM" : "the cloud computer";
      expect(text).toContain(`The built-in browser and ${label} may not share sign-ins.`);
      expect(text).toContain(`When you pick the surface for a new task and the user did not name a place, if you already saw its site signed in on ${label} with the account it needs, pick ${label} instead of the Browser tab, unless the task needs something already in the Browser tab, such as a cart; if the site turns out signed out on ${label}, use the Browser tab when it is signed in there.`);
      expect(text).not.toMatch(/check whether the site is already signed in/);
    }
    expect(surfacePrompt({ computer: "vm", browser: false })).not.toContain("share sign-ins");
    expect(surfacePrompt({ computer: null, browser: true })).not.toContain("share sign-ins");
    expect(surfacePrompt({ computer: "local", browser: true })).not.toContain("share sign-ins");
  });

  it.each(["local", "vm", "cloud"] as const)("keeps browser instructions tied to a mounted browser beside %s", (computer) => {
    for (const opts of [{}, { canSelect: true }, { botOpened: true }]) {
      const alone = surfacePrompt({ computer, browser: false }, opts);
      expect(alone).not.toMatch(/shell-launched browser|selected OpenMausBot browser|built-in browser is a separate browser/);
      expect(alone).toContain("another automation path for the selected OpenMausBot surface");
      expect(alone).toContain("Inspect the current page after navigation");
      const both = surfacePrompt({ computer, browser: true }, opts);
      expect(both).toContain("a shell-launched browser");
      expect(both).toContain("use the selected OpenMausBot browser");
    }
  });

  it("names only the computer when it is the only surface", () => {
    const text = surfacePrompt({ computer: "vm", browser: false });
    expect(text).toMatch(/happens on the Local VM, web pages included/);
    expect(text).toMatch(/no separate built-in browser/);
    expect(text).toMatch(/say in one short sentence where you are working/);
    expect(text).not.toMatch(/Two surfaces/);
    expect(surfacePrompt({ computer: "local", browser: false })).toMatch(/tell them it is on this computer/);
  });

  it("on the person's own computer, sends web work to a connected app first, then the bot's own browser, and their screen last", () => {
    const beside = surfacePrompt({ computer: "local", browser: true });
    expect(beside).toMatch(/Web tasks → the built-in browser/);
    expect(beside).toContain("This computer is the person's own: their screen, their apps and the browsers they are signed in to.");
    expect(beside).toContain("For web work, use a connected app that does it first.");
    expect(beside).toContain("When browser work is allowed and the user has not configured a browser workflow, try your built-in browser, then a cloud computer if select_computer offers one.");
    expect(beside).toContain("Use their own browser or screen only when the task needs their own signed-in session and nothing else works.");
    expect(beside).toContain("OpenMausBot asks them once whether you may, at every approval level except Full access");
    expect(beside).toContain("never mention DevTools, CDP, debugging ports, profiles, grants, binding, attaching, endpoints or drivers");
    const alone = surfacePrompt({ computer: "local", browser: false });
    expect(alone).not.toMatch(/web pages included/);
    expect(alone).toContain("use, in this order: a connected app that does it, web search and fetching pages, a cloud computer if select_computer offers one.");
    expect(alone).toContain("Use their own browser or screen only when the task needs their own signed-in session");
    // Other computers are the bot's own: their wording is unchanged.
    expect(surfacePrompt({ computer: "vm", browser: false })).not.toContain("the person's own");
    expect(surfacePrompt({ computer: "cloud", browser: true })).not.toContain("the person's own");
  });

  it("names only the browser tab when it is the only surface", () => {
    const text = surfacePrompt({ computer: null, browser: true });
    expect(text).toMatch(/happens in the built-in browser tab/);
    expect(text).toMatch(/no desktop computer this turn/);
    // The browser is only the screen: a coding engine's own shell and file tools still work.
    expect(text).not.toMatch(/file or shell computer/);
    expect(text).toContain("your own shell and file tools still work for ordinary code and file tasks");
    expect(text).toMatch(/Browser tab of the Screen panel/);
    expect(text).toMatch(/say in one short sentence where you are working/);
    expect(text).not.toMatch(/happens on the cloud computer/);
  });

  it("explains unavailable tools, and carries the pin line and the note", () => {
    expect(surfacePrompt({ computer: null, browser: false })).toContain("No computer or built-in browser tools are mounted");
    expect(surfacePrompt({ computer: "cloud", browser: false }, { pinned: "cloud" }))
      .toContain("This conversation is pinned to the cloud computer; changing places requires");
    expect(surfacePrompt({ computer: null, browser: false }, { note: " NOTE." })).toBe(" NOTE.");
  });

  it.each([null, "local", "vm", "cloud"] as const)("honors a browser workflow within the selected surface beside %s", (computer) => {
    const text = surfacePrompt({ computer, browser: true }, { pinned: "browser" });
    expect(text).toContain("explicitly configured browser workflow and fallback order");
    expect(text).toContain("only available tools allowed on the selected surface");
    expect(text).toContain("By default, use OpenMausBot's mounted browser/computer tools first");
    expect(text).toContain("use it before any browser or screen");
    expect(text).toContain("verify its result before claiming success");
    expect(text).toContain("a shell-launched browser");
    expect(surfacePrompt({ computer, browser: false })).not.toContain("browser workflow");
  });

  it.each(["local", "vm", "cloud", "browser"] as const)("requires observed results on the actual %s tools", (place) => {
    const text = surfacePrompt({ computer: place === "browser" ? null : place, browser: place === "browser" });
    expect(text).toContain("verify its result before claiming success");
    expect(text).toContain("Announcing an action is not performing it");
    expect(text).toContain("never act on a different computer or describe a host window as a VM");
    expect(text).toContain(place === "browser" ? "use OpenMausBot's mounted browser/computer tools first" : "use OpenMausBot's mounted computer tools first");
    expect(text).toContain("Do not substitute the provider's own desktop");
  });

  it("chooses and starts configured targets through chat instead of requiring menu nudges", () => {
    const text = surfacePrompt({ computer: null, browser: false }, { canSelect: true });
    expect(text).toContain("use select_computer with no arguments");
    expect(text).toContain("surface auto instead of asking them to operate the menu");
    expect(text).toContain("highlight the selected target");
    expect(text).toContain("when it needs desktop apps or capabilities the current Browser lacks, select an available Local VM");
    expect(text).toContain("then you must carry out the task");
    expect(text).not.toContain("ask the user to choose and connect a computer");
  });

  // The rules are the same for every turn that may choose, so a turn's system prompt carries them in its cached half; the
  // turn itself says only that it may.
  it("can leave the selection rules to the standing prompt and say only that this turn may choose", () => {
    for (const mounted of [{ computer: null, browser: false }, { computer: "cloud", browser: true }] as const) {
      const full = surfacePrompt(mounted, { canSelect: true });
      const short = surfacePrompt(mounted, { canSelect: true, selectionRules: false });
      expect(short).toContain("This turn you may choose where to work with select_computer");
      expect(short).not.toContain("use select_computer with no arguments");
      expect(full).toContain("use select_computer with no arguments");
      expect(surfacePrompt(mounted, { selectionRules: false })).toBe(surfacePrompt(mounted, {}));
    }
    const rules = computerSelectionPrompt();
    expect(rules).toContain("on a turn that says you may");
    for (const sentence of ["use select_computer with no arguments", "surface auto instead of asking them to operate the menu", "highlight the selected target",
      "then you must carry out the task", "Never silently replace an explicitly requested VM with the host desktop", "select_computer can provision one for this computer task"]) {
      expect(rules).toContain(sentence);
      expect(surfacePrompt({ computer: null, browser: false }, { canSelect: true })).toContain(sentence);
    }
    const cloud = computerSelectionPrompt({ cloudHome: true });
    expect(cloud).toContain("select an available cloud computer without asking");
    expect(cloud).not.toMatch(/Local VM|host desktop/);
  });

  it("keeps explicit destinations and uses a turn-bound switch when supported", () => {
    const text = surfacePrompt({ computer: "local", browser: false }, { pinned: "local", canSelect: true });
    expect(text).toContain("select the requested available place");
    expect(text).toContain("changing places requires select_computer");
    expect(text).toContain("Never silently replace an explicitly requested VM with the host desktop");
    expect(text).not.toContain("ask the user to change where this conversation works");
  });

  it("sends the person to the Screen panel, the place control both interface modes show", () => {
    const text = surfacePrompt({ computer: "cloud", browser: false }, { pinned: "cloud" });
    expect(text).toContain("explain the mismatch and ask the user to change where this conversation works in the Screen panel");
    expect(text).toContain("changing places requires the user's choice in the Screen panel, not a different tool name");
    expect(text).not.toContain("computer selector");
  });

  it("tells a bot in a thread a bot opened to report back, not to wait for a person at the Screen panel", () => {
    const mismatch = surfacePrompt({ computer: "vm", browser: false }, { botOpened: true });
    expect(mismatch).toContain("tell the bot that gave you this job which place you need and end your turn");
    expect(mismatch).not.toContain("ask the user to change where this conversation works");
    const none = surfacePrompt({ computer: null, browser: false }, { botOpened: true });
    expect(none).toContain("tell the bot that gave you this job which place you need and end your turn");
    expect(none).not.toContain("ask the user to choose where this conversation works");
    expect(surfacePrompt({ computer: "vm", browser: false }, { botOpened: true, canSelect: true }))
      .toBe(surfacePrompt({ computer: "vm", browser: false }, { canSelect: true }));
  });

  const mounts: Array<{ computer: "cloud" | null; browser: boolean }> = [
    { computer: "cloud", browser: false }, { computer: null, browser: true }, { computer: "cloud", browser: true }, { computer: null, browser: false },
  ];
  const shapes = mounts.flatMap((mounted) => ([{}, { canSelect: true }, { canSelect: true, pinned: "cloud" }] as Array<{ canSelect?: boolean; pinned?: "cloud" }>)
    .map((opts) => ({ mounted, opts })));

  it("tells a Cloud home's bots only about the places it has", () => {
    for (const { mounted, opts } of shapes) {
      const text = surfacePrompt(mounted, { ...opts, cloudHome: true });
      expect(text, JSON.stringify({ mounted, opts })).not.toMatch(/Local VM|\bVM\b|host desktop|user's host|host window/);
      if (mounted.computer || mounted.browser) {
        expect(text).toContain(mounted.browser
          ? "the cloud computer is remote, the built-in browser is a separate browser, and the user's own computer cannot be reached from here"
          : "the cloud computer is remote and the user's own computer cannot be reached from here");
        expect(text).toContain("never act on a different computer.");
      }
      if (opts.canSelect) expect(text).toContain("select an available cloud computer without asking");
    }
  });

  // A Cloud conversation on Auto, pinned to the cloud computer by an earlier turn, with the person's PC lent with its
  // screen and Chrome: the paragraph said everything on screen happens on the cloud computer and that their own computer
  // could not be reached, so the bot told them it couldn't use their PC.
  it("tells a Cloud home's bots their lent computer is reached through shared_computer, whatever place is mounted", () => {
    const lent = [{ name: "OFFICE-PC", platform: "win32" as const }];
    for (const { mounted, opts } of shapes) {
      const text = surfacePrompt(mounted, { ...opts, cloudHome: true, ownComputer: lent });
      const where = JSON.stringify({ mounted, opts });
      expect(text, where).not.toContain("cannot be reached from here");
      expect(text, where).not.toContain("Everything you do on screen happens");
      expect(text, where).not.toContain("You cannot open apps, click, or inspect a screen");
      expect(text, where).toContain("Their PC (OFFICE-PC) is reached only through shared_computer, never select_computer: when they ask for something on it, check list_shared_computers, then use shared_computer on it (computer_tools, then computer_call, for its apps and screen), whatever this conversation is pinned to.");
      expect(text, where).toContain("If list_shared_computers says this conversation can't use it, or that it doesn't lend what you need, say so in one sentence");
      if (mounted.computer || mounted.browser) expect(text, where).toContain("and their PC (OFFICE-PC) is not one of these places");
    }
    const pinned = surfacePrompt({ computer: "cloud", browser: false }, { pinned: "cloud", canSelect: true, cloudHome: true, ownComputer: lent });
    expect(pinned).toContain(" The screen tools mounted this turn work on the cloud computer, web pages included, through its own browser");
    expect(pinned).toContain("say so in one sentence and don't do it on the cloud computer instead unless they ask.");
    expect(surfacePrompt({ computer: null, browser: true }, { cloudHome: true, ownComputer: lent })).toContain("no desktop computer is mounted this turn");
    // Never lent yet: still their own computer, reached the same way once it is.
    expect(surfacePrompt({ computer: "cloud", browser: false }, { cloudHome: true, ownComputer: [] })).toContain("Their own computer is reached only through shared_computer");
  });

  it("still says the person's computer can't be reached when the turn has no shared-computer tools", () => {
    for (const { mounted, opts } of shapes.filter(({ mounted }) => mounted.computer || mounted.browser)) {
      const text = surfacePrompt(mounted, { ...opts, cloudHome: true });
      expect(text).toContain("the user's own computer cannot be reached from here");
      expect(text).not.toContain("shared_computer");
    }
  });

  it("leaves every other server's paragraph exactly as it was", () => {
    for (const { mounted, opts } of shapes) {
      expect(surfacePrompt(mounted, { ...opts, cloudHome: false })).toBe(surfacePrompt(mounted, opts));
      // Lending to a desktop server names no Cloud: its own computer is "this computer".
      expect(surfacePrompt(mounted, { ...opts, ownComputer: [{ name: "OFFICE-PC", platform: "win32" }] })).toBe(surfacePrompt(mounted, opts));
    }
    expect(surfacePrompt({ computer: "cloud", browser: true }, { canSelect: true }))
      .toContain("this computer is the user's host, Local VM is an isolated desktop, the cloud computer is remote");
  });

  // A self-hosted server with the person's Mac lent and a Local VM mounted: "open Terminal on my Mac" ran on the Local
  // VM, since only a Cloud home's paragraph said a lent computer is reached through shared_computer.
  it("tells a self-hosted server's bots a computer lent to it is reached through shared_computer", () => {
    const lent = [{ name: "Studio", platform: "darwin" as const }];
    const vm = surfacePrompt({ computer: "vm", browser: false }, { canSelect: true, lentToServer: lent });
    expect(vm).toContain("Their Mac (Studio) is reached only through shared_computer, never select_computer: when they ask for something on it, check list_shared_computers, then use shared_computer on it");
    expect(vm).toContain("say so in one sentence and don't do it on the Local VM instead unless they ask.");
    for (const { mounted, opts } of shapes) {
      expect(surfacePrompt(mounted, { ...opts, lentToServer: lent })).toContain("Their Mac (Studio) is reached only through shared_computer");
      // Nothing lent, or a Cloud home (which says it from ownComputer): no change.
      expect(surfacePrompt(mounted, { ...opts, lentToServer: [] })).toBe(surfacePrompt(mounted, opts));
      expect(surfacePrompt(mounted, { ...opts, cloudHome: true, lentToServer: lent })).toBe(surfacePrompt(mounted, { ...opts, cloudHome: true }));
    }
    // Nothing mounted: the lent computer is still reachable, so the paragraph never says no screen can be reached.
    const none = surfacePrompt({ computer: null, browser: false }, { lentToServer: lent });
    expect(none).not.toContain("You cannot open apps, click, or inspect a screen through OpenMausBot.");
    expect(none).toContain("No place's tools can open apps, click, or inspect a screen this turn.");
    expect(surfacePrompt({ computer: "local", browser: false }, { lentToServer: lent })).toContain("Their Mac (Studio) is reached only through shared_computer");
  });

  // With This computer pickable too, the own-files line said the person's files are on this computer and never on a
  // shared computer: a file on the lent Mac got two routes, one of them the server host.
  it("gives a file on a computer lent to a self-hosted server one route, shared_computer", () => {
    const lent = [{ name: "Studio", platform: "darwin" as const }];
    const thisComputer = { bot: "Ada", platform: "linux" as const };
    const both = surfacePrompt({ computer: "vm", browser: false }, { canSelect: true, lentToServer: lent, thisComputer });
    expect(both).not.toContain("never one of the shared computers");
    expect(both).not.toContain("or \"my PC\") is on this computer");
    expect(both).toContain("A file or folder at a path of this computer (a path such as /home/…) is on this computer, which the Local VM cannot reach.");
    expect(both).toContain("A file or folder on their Mac (Studio) is on that computer: reach it only through shared_computer, as above. When they don't say which computer a file is on, ask in one line.");
    // Nothing lent: the own-files line is unchanged.
    expect(surfacePrompt({ computer: "vm", browser: false }, { canSelect: true, lentToServer: [], thisComputer }))
      .toBe(surfacePrompt({ computer: "vm", browser: false }, { canSelect: true, thisComputer }));
  });

  // On a VPS with a lent PC and no place chosen, "select_computer is the way to connect them" sent a bot asked for
  // desktop apps to a Local VM that was never set up, and This computer (the VPS) was offered for the person's files.
  it("with a lent computer and no place set, says to use it for desktop apps, and offers This computer only where the app runs", () => {
    const lent = [{ name: "OFFICE-PC", platform: "win32" as const }];
    const vps = { bot: "Ada", platform: "linux" as const, desktopApp: false };
    const none = surfacePrompt({ computer: null, browser: true }, { canSelect: true, lentToServer: lent, thisComputer: vps, worksOnAuto: true });
    expect(none).toContain("No other computer is set for this conversation: for desktop apps, use their PC (OFFICE-PC) through shared_computer, and don't select a Local VM or another place for it unless they ask.");
    expect(none).not.toContain("switch it to This computer");
    expect(surfacePrompt({ computer: null, browser: true }, { canSelect: true, lentToServer: lent, thisComputer: { ...vps, desktopApp: true }, worksOnAuto: true })).toContain("switch it to This computer");
    // Works on Off (which refuses the lent screen) or a place the person chose that isn't running: not told to use the PC.
    expect(surfacePrompt({ computer: null, browser: true }, { canSelect: false, lentToServer: lent, worksOnAuto: false })).not.toContain("No other computer is set");
    // A place chosen or pinned: the person picked it, so only the existing lines speak.
    expect(surfacePrompt({ computer: "vm", browser: false }, { canSelect: true, lentToServer: lent, worksOnAuto: true })).not.toContain("No other computer is set");
    expect(surfacePrompt({ computer: null, browser: true }, { pinned: "browser", lentToServer: lent, worksOnAuto: true })).not.toContain("No other computer is set");
    // Nothing lent: unchanged.
    expect(surfacePrompt({ computer: null, browser: true }, { canSelect: true, lentToServer: [], worksOnAuto: true })).not.toContain("No other computer is set");
  });
});

describe("surface parsing", () => {
  it("accepts only the four surfaces off the wire", () => {
    expect(parseSurface("browser")).toBe("browser");
    expect(parseSurface("cloud")).toBe("cloud");
    expect(parseSurface("box")).toBeUndefined();
    expect(parseSurface(42)).toBeUndefined();
    expect(parseSurface(undefined)).toBeUndefined();
  });

  it("folds both cloud backends into one surface", () => {
    expect(surfaceOfComputerKind("box")).toBe("cloud");
    expect(surfaceOfComputerKind("vps")).toBe("cloud");
    expect(surfaceOfComputerKind("vm")).toBe("vm");
    expect(surfaceOfComputerKind("local")).toBe("local");
    expect(surfaceOfComputerKind(null)).toBeNull();
  });
});

it("does not instruct use of a selected browser when no surface is mounted", () => {
  expect(surfacePrompt({ computer: null, browser: false }, { canSelect: true })).not.toContain("For online research");
  expect(surfacePrompt({ computer: null, browser: true })).toContain("For online research");
});

describe("cloudPlaceRefusal", () => {
  const engine = (patch: { computerMcp?: boolean }) => ({ name: "Llama", ...patch });

  it("lets every engine with computer tools use the cloud computer, whatever it runs on", () => {
    expect(cloudPlaceRefusal(engine({ computerMcp: true }), "works-on", "Scout")).toBeNull();
    expect(cloudPlaceRefusal(engine({ computerMcp: true }), "routine", "Scout")).toBeNull();
  });

  it("refuses an engine without computer tools as one state, its fix the same whatever the source", () => {
    const refused = cloudPlaceRefusal(engine({ computerMcp: false }), "works-on", "Scout")!;
    expect(refused).toMatchObject({ name: "PlaceUnavailableError", place: "cloud", row: { state: "cc-cannot", params: { bot: "Scout", model: "Llama" }, source: "works-on" } });
    expect(refused.message).toBe("Llama can't use a desktop. Choose a model that can, such as Claude or ChatGPT. Choose another model in Scout's settings.");
    for (const source of ["pin", "routine", "room"] as const) {
      expect(cloudPlaceRefusal(engine({}), source, "Scout")?.message).toBe(refused.message);
    }
  });
});

describe("computerToolsRefusal", () => {
  it("refuses a Tool selection without the computer with one action: the setting that changes it", () => {
    const refused = computerToolsRefusal({ deny: ["mcp:computer:*"] }, "works-on", "Scout")!;
    expect(refused).toMatchObject({ name: "PlaceUnavailableError", place: "cloud", row: { state: "cc-tools-off", params: { bot: "Scout" }, source: "works-on" } });
    const line = "What Scout can use doesn't include a desktop. Change what Scout can use in its settings.";
    expect(refused.message).toBe(line);
    for (const source of ["pin", "routine", "room"] as const) {
      expect(computerToolsRefusal({ allow: ["native:*"] }, source, "Scout")?.message).toBe(line);
    }
    expect(computerToolsRefusal({ allow: ["native:*"] }, "auto-pin", "Scout")?.message)
      .toBe("What Scout can use doesn't include a desktop. This conversation is back on Auto. Change what Scout can use in its settings.");
  });

  it("lets every selection that keeps a computer tool through", () => {
    expect(computerToolsRefusal(undefined, "works-on", "Scout")).toBeNull();
    expect(computerToolsRefusal({ allow: ["native:*", "mcp:computer:screenshot"] }, "works-on", "Scout")).toBeNull();
    expect(computerToolsRefusal({ deny: ["mcp:computer:exec"] }, "works-on", "Scout")).toBeNull();
  });
});

describe("placeUnavailable", () => {
  it("words a passing cause's way on by where the place came from, and never says Set Works on to Auto", () => {
    const cause = (source: "works-on" | "pin" | "auto-pin" | "routine" | "room") =>
      placeUnavailable("cloud", { state: "cc-no-start", params: { bot: "Scout" }, source }).message;
    expect(cause("works-on")).toBe("Scout's cloud desktop didn't start. Try again.");
    expect(cause("pin")).toBe("Scout's cloud desktop didn't start. Clear this conversation's place in the composer to continue.");
    expect(cause("auto-pin")).toBe("Scout's cloud desktop didn't start. This conversation is back on Auto. Send your message again.");
    expect(cause("routine")).toBe("Scout's cloud desktop didn't start. Change where this routine runs.");
    expect(cause("room")).toBe("Scout's cloud desktop didn't start.");
    expect(placeUnavailable("vm", { state: "place-failed", params: { bot: "Scout", cause: "The private desktop isn't ready." }, source: "works-on" }))
      .toMatchObject({ name: "PlaceUnavailableError", place: "vm", message: "The private desktop isn't ready. Check it in the Screen panel." });
  });

  it("keeps the whole cause: no row cuts it", () => {
    const long = `${"x".repeat(400)}.`;
    expect(placeUnavailable("vm", { state: "place-failed", params: { bot: "Scout", cause: long }, source: "works-on" }).message)
      .toBe(`${long} Check it in the Screen panel.`);
  });
});

describe("a connected app before any screen", () => {
  const RULE = "When a connected app can do the task, use it before any browser or screen. If that app is refused or fails, say so in one plain line with what fixes it (connecting it, or who can). If the app instructions rule out a screen, never offer or use one, even on request. If the app was refused or failed and a screen is allowed, ask before using it instead.";
  it("is said wherever a browser or a screen is mounted, a Cloud home's too", () => {
    for (const mounted of [{ computer: "local" as const, browser: true }, { computer: "local" as const, browser: false }, { computer: "cloud" as const, browser: true }, { computer: null, browser: true }]) {
      expect(surfacePrompt(mounted), JSON.stringify(mounted)).toContain(RULE);
      expect(surfacePrompt(mounted)).not.toContain("Otherwise, ask before doing the task on a screen");
      expect(surfacePrompt(mounted, { cloudHome: true }), JSON.stringify(mounted)).toContain(RULE);
    }
  });
  it("is not said where nothing on a screen can be done", () => {
    expect(surfacePrompt({ computer: null, browser: false })).not.toContain(RULE);
  });
});

// A bot on an API model working on its Private desktop was asked to write into the person's OneDrive folder and sent them
// to a "Settings → Computers" screen that does not exist, instead of switching itself to This computer.
describe("files on this computer while the bot works elsewhere", () => {
  const ON_PRIVATE_DESKTOP = { thisComputer: { bot: "Ada", platform: "win32" as const } };

  it("names the real control, in the words the app shows", () => {
    const catalog = englishCatalog as Record<string, string>;
    const control = whereWorksControl("Ada");
    expect(control).toContain(catalog["chat.botScreen"]);
    expect(control).toContain(catalog["computer.simple.whereWorks"]!.replace("{name}", "Ada"));
    expect(control).toContain(catalog["vm.dest.local"]);
    expect(thisComputerSwitch({ place: "vm", bot: "Ada", canSelect: false })).toContain(catalog["vm.dest.vm"]);
  });

  it("tells a bot that can switch to offer it in one line and call select_computer, with the person's own way if that is refused", () => {
    const text = thisComputerSwitch({ place: "vm", bot: "Ada", canSelect: true });
    expect(text).toBe("This bot works on its Private desktop, not on this computer. "
      + "For ordinary code and file tasks, use your own shell and file tools when they can already access the requested files within their existing sandbox and permissions; a local path alone does not require switching computers. "
      + "To use this computer's OpenMausBot desktop or file tools, switch it to This computer: "
      + "say so in one line, call select_computer with surface \"local\", then end your turn; the request continues on this computer by itself, "
      + "and the person allows it with one tap unless they gave you Full access. "
      + "If select_computer refuses, ask the person to open Bot's screen in this chat and choose This computer under “Where Ada works”. "
      + "No other setting or menu does this, so never name one.");
  });

  it("lets a person's own request keep This computer as the bot's Works on through the settings it changes from chat", () => {
    const text = thisComputerSwitch({ place: "vm", bot: "Ada", canSelect: true, botId: "bot-7" });
    expect(text).toContain("When the person asks you to keep using this computer, also keep it there: "
      + "app_settings set, id \"bots.settings\", value {\"botId\":\"bot-7\",\"computer\":\"local\"}; it applies at once with Undo.");
    // An allow-once tap is for one request; a turn that is not the person's own line never hears of a lasting move.
    expect(text).not.toContain("says yes");
    expect(thisComputerSwitch({ place: "vm", bot: "Ada", canSelect: false, botId: "bot-7" })).not.toContain("app_settings");
    expect(surfacePrompt({ computer: "vm", browser: true }, { canSelect: false, thisComputer: { bot: "Ada", botId: "bot-7", platform: "win32" } }))
      .not.toContain("app_settings");
  });

  it("gives a bot that cannot switch only the person's control, never a tool it lacks", () => {
    const text = thisComputerSwitch({ place: "cloud", bot: "Ada", canSelect: false });
    expect(text).toContain("This bot works on its Cloud desktop, not on this computer.");
    expect(text).toContain("switch it to This computer: ask the person to open Bot's screen in this chat and choose This computer under “Where Ada works”.");
    expect(text).not.toContain("select_computer");
    expect(thisComputerSwitch({ place: null, bot: "Ada", canSelect: false })).toMatch(/^This bot does not work on this computer this turn\./);
  });

  it("offers the switch in the prompt of a bot on its Private desktop, for any engine", () => {
    const text = surfacePrompt({ computer: "vm", browser: true }, { canSelect: true, ...ON_PRIVATE_DESKTOP });
    expect(text).toContain("A file or folder on the person's own computer (a path such as C:\\Users\\…, their Desktop, Documents, Downloads or OneDrive, or \"my PC\") is on this computer, which the Local VM cannot reach");
    expect(text).toContain("call select_computer with surface \"local\", then end your turn");
    expect(text).toContain("“Where Ada works”");
    expect(surfacePrompt({ computer: "vm", browser: true }, { canSelect: true, thisComputer: { bot: "Ada", botId: "bot-7", platform: "win32" } }))
      .toContain("{\"botId\":\"bot-7\",\"computer\":\"local\"}");
    expect(text).not.toMatch(/Settings →/);
    const browserOnly = surfacePrompt({ computer: null, browser: true }, { canSelect: false, thisComputer: { bot: "Ada", platform: "darwin" } });
    expect(browserOnly).toContain("a path such as /Users/…");
    expect(browserOnly).toContain("ask the person to open Bot's screen in this chat and choose This computer under “Where Ada works”");
    expect(browserOnly).not.toContain("select_computer with surface");
  });

  it("says nothing of it on this computer, on a Cloud home, to a bot only bots drive, or where This computer is not offered", () => {
    const sentence = "A file or folder on the person's own computer";
    expect(surfacePrompt({ computer: "local", browser: true }, { canSelect: true, ...ON_PRIVATE_DESKTOP })).not.toContain(sentence);
    expect(surfacePrompt({ computer: "cloud", browser: true }, { canSelect: true, cloudHome: true, ...ON_PRIVATE_DESKTOP })).not.toContain(sentence);
    expect(surfacePrompt({ computer: "vm", browser: false }, { botOpened: true, ...ON_PRIVATE_DESKTOP })).not.toContain(sentence);
    expect(surfacePrompt({ computer: "vm", browser: true }, { canSelect: true })).not.toContain(sentence);
  });

  it.each(["linux", "darwin", "win32"] as const)("keeps authorized native file access separate from computer selection on %s", (platform) => {
    for (const canSelect of [false, true]) {
      for (const computer of [null, "vm", "cloud"] as const) {
        for (const browser of [false, true]) {
          for (const lentToServer of [undefined, [{ name: "Studio", platform: "darwin" as const }]]) {
            const text = surfacePrompt({ computer, browser }, {
              canSelect, pinned: computer ?? (browser ? "browser" : undefined),
              thisComputer: { bot: "Ada", platform }, lentToServer,
            });
            expect(text).toContain("when they can already access the requested files within their existing sandbox and permissions");
            expect(text).toContain("a local path alone does not require switching computers");
            expect(text).toContain("To use this computer's OpenMausBot desktop or file tools, switch it to This computer:");
            expect(text).not.toContain("To use files on this computer, switch");
            if (canSelect) expect(text).toContain('call select_computer with surface "local", then end your turn');
            else expect(text).not.toContain('call select_computer with surface "local"');
            if (computer) expect(text).toContain(`This conversation is pinned to ${computer === "vm" ? "the Local VM" : "the cloud computer"}`);
            if (lentToServer) expect(text).toContain("reach it only through shared_computer");
            if (!computer && browser) expect(text).toContain("your own shell and file tools still work for ordinary code and file tasks");
          }
        }
      }
    }
  });

  it("keeps native-file switch advice out of local, Cloud-home and report-back prompts", () => {
    for (const browser of [false, true]) {
      for (const opts of [{}, { cloudHome: true }, { botOpened: true }]) {
        const text = surfacePrompt({ computer: opts.cloudHome ? "cloud" : opts.botOpened ? "vm" : "local", browser }, { ...ON_PRIVATE_DESKTOP, ...opts });
        expect(text).not.toContain("a local path alone does not require switching computers");
        expect(text).not.toContain("To use this computer's OpenMausBot desktop or file tools");
        if (opts.botOpened) expect(text).toContain("tell the bot that gave you this job which place you need and end your turn");
        if (opts.cloudHome) expect(text).toContain("the user's own computer cannot be reached from here");
      }
    }
  });

  it("recognises a path only this computer's own disk has, by the platform it runs on", () => {
    for (const command of [
      "mkdir -p \"C:\\Users\\ana\\OneDrive\\Reports\"", "cp report.pdf C:/Users/ana/Desktop/", "dir %USERPROFILE%\\Documents",
      "type %OneDriveConsumer%\\notes.txt", "copy a.txt \\\\nas\\share\\a.txt",
    ]) expect(namesHostPath(command, "win32"), command).toBe(true);
    for (const command of [
      "ls /home/cua/workspace", "curl -s https://example.com/a:b", "echo \"ratio 3:1\"", "python3 make_report.py",
    ]) expect(namesHostPath(command, "win32"), command).toBe(false);
    expect(namesHostPath("cat '/Users/ana/Library/Mobile Documents/notes.txt'", "darwin")).toBe(true);
    expect(namesHostPath("ls /home/cua/Users/x", "darwin")).toBe(false);
    expect(namesHostPath("ls /home/ana/Documents", "linux")).toBe(true);
    for (const command of ["ls /home/cua/workspace && ls /home/cua", "cd /home/cua&&ls", "cd /home/cua;ls", "(cd /home/cua)", "PATH=/home/cua:/usr/bin make", "ls /home/*"]) {
      expect(namesHostPath(command, "linux"), command).toBe(false);
    }
    expect(namesHostPath("cat /home/cua.backup/x", "linux")).toBe(true);
    expect(namesHostPath(undefined, "win32")).toBe(false);
  });
});

describe("a vm_exec command that names this computer's own paths", () => {
  const failed = { exitCode: 1, timedOut: false };
  const ran = { exitCode: 0, timedOut: false };

  it("runs as written when it only mentions one, so writing or passing such a path along is never refused", () => {
    for (const [command, platform] of [
      ["echo 'C:\\Users\\x' > notes.txt", "win32"], ["docker -v d:/data:/data alpine true", "win32"], ["printf a:/b", "win32"],
      ["cat <<'EOF' > readme.md\nCopy it to /Users/you/Desktop\nEOF", "darwin"],
    ] as const) {
      expect(failedOnHostPath(command, ran, platform), command).toBe(false);
    }
  });

  it("carries the switch only when the command failed and named such a path", () => {
    expect(failedOnHostPath("mkdir \"C:\\Users\\ana\\OneDrive\\Reports\"", failed, "win32")).toBe(true);
    expect(failedOnHostPath("ls /Users/ana/Desktop", { exitCode: 2 }, "darwin")).toBe(true);
    expect(failedOnHostPath("ls /Users/ana/Desktop", { exitCode: 124, timedOut: true }, "darwin")).toBe(false);
    expect(failedOnHostPath("ls /nope", failed, "darwin")).toBe(false);
    expect(failedOnHostPath("ls /Users/ana/Desktop", failed, "linux")).toBe(false);
  });
});

describe("a thread's own computer", () => {
  const turn = (worksOn: "cloud" | "vm" | "local" | "browser" | "off" | undefined, task?: { surface?: "cloud" | "vm" | "local" | "browser"; surfaceSource?: "user" | "auto" }) =>
    resolveSurface({ destination: worksOn, pinnedSurface: chosenPin(task), browserOn: true });

  it("runs on the thread's choice over the bot's, and on the bot's once cleared", () => {
    expect(turn("cloud", { surface: "vm", surfaceSource: "user" })).toMatchObject({ computer: "vm", pinned: "vm" });
    expect(turn("vm", { surface: "local", surfaceSource: "user" })).toMatchObject({ computer: "local", pinned: "local" });
    expect(turn(undefined, { surface: "cloud", surfaceSource: "user" })).toMatchObject({ computer: "cloud", pinned: "cloud" });
    expect(turn("cloud", {})).toMatchObject({ computer: "cloud", pinned: null });
    expect(turn(undefined, {})).toMatchObject({ computer: undefined, pinned: null });
  });

  it("takes an Auto pin for no choice of the person's, and lets the bot's Off beat any choice", () => {
    expect(turn("vm", { surface: "local", surfaceSource: "auto" })).toMatchObject({ computer: "vm", pinned: null });
    expect(turn("off", { surface: "vm", surfaceSource: "user" })).toMatchObject({ computer: "off", browser: false, pinned: null });
  });
});
