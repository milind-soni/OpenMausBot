// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { phraseAt, phraseHoldMs } from "@/lib/live-activity";
import { PRESENCE_OUT_MS, TurnPresence } from "./TurnPresence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const thinking = ["Thinking", "Mulling it over", "Piecing it together", "Chipping away"];
const seed = "bot:thread:1";

let host: HTMLDivElement;
let root: Root;

function render(props: Record<string, unknown>) {
  act(() => root.render(createElement(TurnPresence, { avatar: null, visible: true, seed, since: null, ...props })));
}

const visibleText = () =>
  Array.from(host.querySelectorAll(".thinking-shimmer:not([aria-hidden])")).map((node) => node.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("TurnPresence phrases", () => {
  it("holds each phrase for its seeded 4 to 6 seconds, then moves on", () => {
    render({ phrases: thinking, phase: "think" });
    expect(visibleText()).toEqual(["Thinking"]);
    const hold = phraseHoldMs(`${seed}|think`, 0);
    act(() => void vi.advanceTimersByTime(hold - 1));
    expect(visibleText()).toEqual(["Thinking"]);
    act(() => void vi.advanceTimersByTime(1));
    expect(visibleText()).toEqual([phraseAt(thinking, `${seed}|think`, 1)]);
  });

  it("swaps one phrase for the next and never draws two at once", () => {
    // The fading old phrase sat out of flow: a longer one drew over the size beside it ("Piecing it together" over "· 2 KB").
    render({ label: "Working", phrases: thinking, phase: "think", since: Date.now(), size: "2 KB" });
    act(() => void vi.advanceTimersByTime(phraseHoldMs(`${seed}|think`, 0)));
    const drawn = () => Array.from(host.querySelectorAll("[data-turn-now] .thinking-shimmer")).map((node) => node.textContent);
    expect(drawn()).toEqual([phraseAt(thinking, `${seed}|think`, 1)]);
    expect(host.querySelector(".turn-phrase-in")).not.toBeNull();
    act(() => void vi.advanceTimersByTime(320));
    expect(drawn()).toEqual([phraseAt(thinking, `${seed}|think`, 1)]);
  });

  it("starts a new step at its plain label", () => {
    render({ phrases: thinking, phase: "think" });
    act(() => void vi.advanceTimersByTime(phraseHoldMs(`${seed}|think`, 0)));
    render({ phrases: ["Searching the web", "Looking it up"], phase: "web" });
    expect(visibleText()).toEqual(["Searching the web"]);
  });

  it("starts a returning phase over, even after a step too short to swap", () => {
    render({ phrases: thinking, phase: "think" });
    act(() => void vi.advanceTimersByTime(phraseHoldMs(`${seed}|think`, 0)));
    expect(visibleText()).not.toEqual(["Thinking"]);
    render({ phrases: ["Reading a file", "Reading through"], phase: "read" });
    act(() => void vi.advanceTimersByTime(1000));
    render({ phrases: thinking, phase: "think" });
    expect(visibleText()).toEqual(["Thinking"]);
  });

  it("keeps a single phrase steady", () => {
    render({ phrases: ["Running the test suite"], phase: "spoken" });
    act(() => void vi.advanceTimersByTime(60_000));
    expect(visibleText()).toEqual(["Running the test suite"]);
    expect(host.querySelector(".turn-phrase-out")).toBeNull();
  });

  it("still takes a plain label, as the sidebar-era callers pass", () => {
    const markup = renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: true, label: "Running a command", since: 1 }));
    expect(markup).toContain("Running a command");
    expect(markup).toContain("thinking-shimmer");
  });
});

describe("the status line", () => {
  const line = () => {
    const shown = host.querySelector("[data-turn-status]");
    return shown?.textContent?.replace(/\s+/g, " ").trim();
  };

  it("reads Working, the time, what is happening now and how much is written", () => {
    vi.setSystemTime(100_000);
    render({ label: "Working", since: 28_000, phrases: ["Writing index.html"], phase: "live:w", size: "14 KB" });
    expect(line()).toBe("Working · 1m 12s · Writing index.html · 14 KB");
    expect(visibleText(), "the live part shimmers, the lead does not").toEqual(["Writing index.html"]);
  });

  it("is the lead and the timer alone when nothing is reported, and the lead shimmers", () => {
    vi.setSystemTime(100_000);
    render({ label: "Working", since: 88_000 });
    expect(line()).toBe("Working · 12s");
    expect(visibleText()).toEqual(["Working"]);
    expect(host.querySelector("[data-turn-size]")).toBeNull();
  });

  it("fades the first phrase in from nothing, never from the lead", () => {
    render({ label: "Working", since: null });
    render({ label: "Working", since: null, phrases: ["Thinking"], phase: "think" });
    expect(host.querySelector(".turn-phrase-out")).toBeNull();
    expect(line()).toBe("Working · Thinking");
  });
});

describe("a long step's quiet part", () => {
  const line = () => host.querySelector("[data-turn-status]")?.textContent?.replace(/\s+/g, " ").trim();

  it("follows the step with how it is doing, and counts the time since its last output on its own", () => {
    vi.setSystemTime(1_000_000);
    render({ label: "Working", since: 1_000_000 - 72_000, phrases: ["Running scrape.py"], phase: "step", hover: "python3 scrape.py --pages 40", quiet: { kind: "busy" } });
    expect(line()).toBe("Working · 1m 12s · Running scrape.py · busy, no output yet");
    expect(host.querySelector("[data-turn-now]")?.getAttribute("title")).toBe("python3 scrape.py --pages 40");
    render({ label: "Working", since: 1_000_000 - 72_000, phrases: ["Running scrape.py"], phase: "step", quiet: { kind: "output", at: 1_000_000 - 30_000 } });
    expect(host.querySelector("[data-turn-quiet]")?.textContent).toBe("last output just now");
    act(() => void vi.advanceTimersByTime(45_000));
    expect(host.querySelector("[data-turn-quiet]")?.textContent).toBe("last output 1 min ago");
  });

  it("says it in Simple mode too, after the one phrase", () => {
    render({ simple: true, phrases: ["Running scrape.py"], phase: "step", quiet: { kind: "network" } });
    expect(line()).toBe("Running scrape.py · waiting on the network");
  });
});

describe("the Now card", () => {
  const toggle = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]");
  const card = () => host.querySelector("[role=region]");
  const open = (extra: Record<string, unknown> = {}) =>
    render({ label: "Working", since: Date.now(), phrases: ["Running scrape.py"], phase: "step", card: createElement("p", null, "steps"), cardLabel: "What Ledger is doing", ...extra });

  it("is one calm line by default; a click unfolds the card under it and another folds it", () => {
    open();
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle()?.getAttribute("aria-label")).toBe("What Ledger is doing");
    expect(card()).toBeNull();
    act(() => toggle()!.click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(card()?.textContent).toBe("steps");
    expect(toggle()?.getAttribute("aria-controls")).toBe(card()?.id);
    act(() => toggle()!.click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(card()).toBeNull();
  });

  it("folds on Escape and gives focus back to the line", () => {
    open();
    act(() => toggle()!.click());
    toggle()!.focus();
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("leaves Escape to whatever else has the focus", () => {
    const field = document.createElement("textarea");
    document.body.append(field);
    open();
    act(() => toggle()!.click());
    field.focus();
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(card()).not.toBeNull();
    field.remove();
  });

  it("is a plain line with nothing to show, in Simple mode a button as well, and folds when the turn ends", () => {
    render({ label: "Working", since: Date.now(), phrases: ["Thinking"], phase: "think" });
    expect(toggle()).toBeNull();
    open({ simple: true });
    act(() => toggle()!.click());
    expect(card()).not.toBeNull();
    render({ visible: false, card: createElement("p", null, "steps"), cardLabel: "What Ledger is doing" });
    act(() => void vi.advanceTimersByTime(300));
    open({ simple: true });
    expect(toggle()?.getAttribute("aria-expanded"), "a new turn starts folded").toBe("false");
  });
});

describe("thinking shimmer box", () => {
  const css = readFileSync("src/styles.css", "utf8");

  it("pads the phrase and its sheen past ascenders, descenders and arabic marks without moving the layout", () => {
    const rule = css.match(/\.thinking-shimmer \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toMatch(/padding: 0\.35em 0\.12em/);
    expect(rule).toMatch(/margin: -0\.35em -0\.12em/);
    const copy = css.match(/\.thinking-sheen > span::before \{[^}]*\}/)?.[0] ?? "";
    expect(copy).toMatch(/padding: 0\.35em 0\.12em/);
    expect(copy).toContain("content: attr(data-text) / \"\"");
  });

  it("sweeps the sheen smoothly by transform alone, on promoted layers, so the compositor runs it", () => {
    for (const name of ["sheen-band", "sheen-letters"]) {
      const frames = css.match(new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\r?\\n\\}`))?.[1] ?? "";
      const properties = [...frames.matchAll(/([a-z-]+):/g)].map((match) => match[1]);
      expect(new Set(properties)).toEqual(new Set(["transform", "animation-timing-function"]));
      expect(frames).not.toMatch(/steps\(/);
    }
    for (const layer of [/\.thinking-sheen > span \{[^}]*\}/, /\.thinking-sheen > span::before \{[^}]*\}/]) {
      expect(css.match(layer)?.[0]).toContain("will-change: transform");
    }
  });

  it("keeps the phrase's text to one copy for screen readers, selection and tests", () => {
    render({ label: "Running a command", since: null });
    const phrase = host.querySelector(".thinking-shimmer")!;
    expect(phrase.textContent).toBe("Running a command");
    expect(phrase.querySelector(".thinking-sheen")?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("TurnPresence arriving", () => {
  it("is drawn in the commit that makes it visible, entering, not a frame later", () => {
    const atCommit: boolean[] = [];
    function Probe({ visible }: { visible: boolean }) {
      useLayoutEffect(() => { atCommit.push(Boolean(host.querySelector(".turn-presence .turn-mascot-in"))); });
      return createElement(TurnPresence, { avatar: null, visible, seed, since: null });
    }
    act(() => root.render(createElement(Probe, { visible: false })));
    act(() => root.render(createElement(Probe, { visible: true })));
    expect(atCommit.slice(0, 2)).toEqual([false, true]);
    // Back after it left: it enters again rather than drawing the way out it last played.
    act(() => root.render(createElement(Probe, { visible: false })));
    act(() => void vi.advanceTimersByTime(400));
    atCommit.length = 0;
    act(() => root.render(createElement(Probe, { visible: true })));
    expect(atCommit[0]).toBe(true);
    expect(host.querySelector(".turn-mascot-out")).toBeNull();
  });
});

describe("TurnPresence's motion", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const ms = (rule: string) => {
    const value = css.match(new RegExp(String.raw`\.${rule} \{[^}]*animation: [\w-]+ (\d+)ms`))?.[1];
    return value === undefined ? NaN : Number(value);
  };
  const from = (name: string) => css.match(new RegExp(String.raw`@keyframes ${name} \{[\s\S]*?scale\(([\d.]+)\)`))?.[1];

  it("arrives and leaves inside the 300ms ceiling, growing from 96% rather than from far smaller", () => {
    expect(ms("turn-mascot-in")).toBeLessThanOrEqual(200);
    expect(ms("turn-answer")).toBeLessThanOrEqual(300);
    for (const name of ["turn-mascot-in", "turn-mascot-out", "turn-answer-in"]) expect(from(name)).toBe(name === "turn-mascot-out" ? "1" : "0.96");
  });

  it("is taken off the page as its way out ends", () => {
    expect(ms("turn-mascot-out")).toBe(PRESENCE_OUT_MS);
    render({ visible: true });
    render({ visible: false });
    act(() => void vi.advanceTimersByTime(PRESENCE_OUT_MS - 1));
    expect(host.querySelector(".turn-mascot-out")).not.toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(host.querySelector(".turn-presence")).toBeNull();
  });
});

describe("TurnPresence's room", () => {
  const tail = () => host.querySelector<HTMLElement>("[data-turn-tail]");

  it("keeps the line's room while it is gone, in the same place and size, so nothing moves as it comes and goes", () => {
    render({ visible: false, simple: true, reserve: true, className: "-mt-3" });
    expect(host.querySelector(".turn-presence")).toBeNull();
    expect(tail()!.getAttribute("aria-hidden")).toBe("true");
    expect([...tail()!.classList]).toEqual(expect.arrayContaining(["h-9", "-mt-3"]));
    expect(tail()!.childElementCount).toBe(0);

    render({ visible: true, simple: true, reserve: true, className: "-mt-3" });
    expect(tail()).toBeNull();
    const line = host.querySelector<HTMLElement>(".turn-presence")!;
    expect(line.classList).toContain("-mt-3");
    expect(line.firstElementChild!.classList, "the line is as tall as the room it takes").toContain("h-9");

    render({ visible: false, simple: true, reserve: true, className: "-mt-3" });
    expect(host.querySelector(".turn-presence"), "fading out, it still holds the room").not.toBeNull();
    act(() => void vi.advanceTimersByTime(300));
    expect(host.querySelector(".turn-presence")).toBeNull();
    expect([...tail()!.classList]).toEqual(expect.arrayContaining(["h-9", "-mt-3"]));
  });

  it("leaves nothing behind unless asked to keep its room", () => {
    render({ visible: false });
    expect(host.innerHTML).toBe("");
  });
});
