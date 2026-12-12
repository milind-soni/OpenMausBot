import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

// Tailwind v4 wraps every hover:/group-hover: rule in @media (hover: hover), so on a touch screen a hover-revealed
// control never shows: each needs a touch: counterpart and a keyboard-focus reveal.

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");
const stylesPath = join(srcRoot, "styles.css");
const styles = readFileSync(stylesPath, "utf8");

// Keyed by file and a class-string snippet, so a stale entry fails instead of silently widening.
const notActions: Array<{ file: string; snippet: string; why: string }> = [
  { file: "components/ChatView.tsx", snippet: "self-end pb-1 text-[12px] font-medium leading-4 tabular-nums", why: "message timestamp, informational" },
  { file: "components/RoomTextMessage.tsx", snippet: "self-end pb-1 text-[12px] font-medium leading-4 tabular-nums", why: "message timestamp, informational" },
  { file: "components/ScreenFrame.tsx", snippet: "group-hover/image:opacity-100", why: "aria-hidden zoom hint; the whole image is the tap target" },
  { file: "components/AttachmentPreview.tsx", snippet: "group-hover/image:opacity-100", why: "zoom hint; the whole image is the tap target" },
  { file: "components/remote-desktop-panel.tsx", snippet: "bg-black/65 py-2", why: "caption; the whole preview is the tap target" },
  { file: "components/routines/CalendarSidebar.tsx", snippet: "text-[9px]", why: "'Drag' hint badge, not a control" },
  { file: "components/routines/CalendarEventCard.tsx", snippet: "cursor-ns-resize", why: "mouse drag-resize handle for call events" },
  { file: "components/ComputerPanel.tsx", snippet: "opacity-80", why: "already visible at 80% without hover" },
  { file: "components/bot-panel/PanelHero.tsx", snippet: "whitespace-nowrap rounded-md border border-hairline bg-menu", why: "\"Edit avatar\" tooltip; the avatar button itself is the tap target" },
  { file: "components/ChatView.tsx", snippet: "-ml-2.5 w-0 shrink-0 text-ink-secondary", why: "decorative chevron in the Simple bot pill; the whole pill is the tap target" },
  { file: "components/ChatHeadPill.tsx", snippet: "-ml-2 flex w-0 shrink-0 overflow-hidden opacity-0", why: "decorative chevron in the Simple bot badge; the whole badge is the tap target" },
  { file: "components/ThreadSwitcherPill.tsx", snippet: "opacity-0 group-hover/pill:opacity-100 group-focus-visible/threads:opacity-100", why: "decorative chevron in the Simple thread pill, shown on keyboard focus too; the thread's name is the tap target" },
  { file: "components/RoomHeader.tsx", snippet: "-ml-1 w-0 shrink-0 text-ink-secondary", why: "decorative chevron on the Simple room name; the whole name is the tap target" },
  { file: "components/SidebarConnectApps.tsx", snippet: "opacity-60 grayscale", why: "decorative app logos, already visible at 60% without hover; the whole Apps row is the tap target" },
  { file: "components/SidebarThreadLabels.tsx", snippet: "pointer-events-none absolute end-1 flex size-6", why: "hiding a thread on a touch screen goes through the bot panel's thread list; a ✕ on every sub-row would crowd the sidebar" },
  { file: "components/SidebarThreadLabels.tsx", snippet: "group-hover/label:[mask-image", why: "the title fading under the hover ✕; nothing to tap" },
  { file: "components/SidebarThreadLabels.tsx", snippet: "transition-opacity duration-[120ms] group-hover/label:opacity-0", why: "the status mark making room for the hover ✕; nothing to tap" },
  { file: "components/RichTable.tsx", snippet: "min-w-0 truncate pe-2 text-[12px] tabular-nums transition-opacity group-hover/table:opacity-0", why: "the row count making room for the table card's hover plate; nothing to tap" },
  { file: "components/BotPlaceMark.tsx", snippet: "text-ink-secondary opacity-0 transition-opacity duration-150", why: "where a bot lives, not a control: on a touch screen it shows only while it says something (working, asleep, can't be reached), since a device icon on every phone row is noise; a screen reader hears it on every row" },
  { file: "components/PlacesRail.tsx", snippet: "h-2 opacity-0 group-hover/tile:opacity-100", why: "decorative pill beside a rail tile on hover; the tile is the tap target and has its own focus ring" },
  { file: "components/BotProfileAvatarCard.tsx", snippet: "-top-7 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-md border border-hairline/50 bg-menu", why: "expression name tooltip in the Mascot picker; the expression button itself is the tap target and carries the name in its aria-label" },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

type Literal = { file: string; line: number; text: string };

function classLiterals(): Literal[] {
  const found: Literal[] = [];
  for (const path of sourceFiles(srcRoot)) {
    const source = readFileSync(path, "utf8");
    for (const match of source.matchAll(/"([^"\n]*)"|`([^`]*)`/g)) {
      const text = match[1] ?? match[2] ?? "";
      if (!/group-hover(?:\/[\w-]+)?:/.test(text)) continue;
      found.push({
        file: relative(srcRoot, path).split("\\").join("/"),
        line: source.slice(0, match.index).split("\n").length,
        text,
      });
    }
  }
  return found;
}

const revealUtility = /group-hover(?:\/[\w-]+)?:(opacity-\d+|pointer-events-auto|pr-\[[^\]]+\])/g;

function missingTouchCounterparts(literal: Literal): string[] {
  const tokens = literal.text.split(/\s+/);
  const missing: string[] = [];
  for (const [, utility] of literal.text.matchAll(revealUtility)) {
    const has =
      utility === "opacity-0"
        ? tokens.includes("touch:opacity-0")
        : utility.startsWith("opacity-")
          ? tokens.some((token) => /^touch:opacity-(?:[1-9]\d*)$/.test(token))
          : tokens.includes(`touch:${utility}`);
    if (!has) missing.push(utility);
  }
  return missing;
}

function revealsOnFocus(text: string): boolean {
  return /(^|\s)(focus-visible|focus-within|group-focus-within(?:\/[\w-]+)?):opacity-100(\s|$)/.test(text);
}

function isNotAction(literal: Literal): boolean {
  return notActions.some((entry) => entry.file === literal.file && literal.text.includes(entry.snippet));
}

describe("hover-only actions on touch screens", () => {
  it("defines a touch variant for devices without hover", () => {
    expect(/@custom-variant touch \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*@slot;/.test(styles)).toBe(true);
  });

  it("compiles touch: utilities inside the no-hover media query and leaves hover gated to mice", async () => {
    const tailwindRoot = dirname(fileURLToPath(import.meta.resolve("tailwindcss/package.json")));
    const compiler = await compile(styles, {
      base: srcRoot,
      loadStylesheet: async (id, base) => {
        const path = id === "tailwindcss" ? join(tailwindRoot, "index.css") : id.startsWith("tailwindcss/")
          ? join(tailwindRoot, id.slice("tailwindcss/".length))
          : id.startsWith(".") ? join(base, id) : fileURLToPath(import.meta.resolve(id));
        return { path, base: dirname(path), content: readFileSync(path, "utf8") };
      },
    });
    const css = compiler.build(["touch:opacity-100", "group-hover:opacity-100"]);
    // One media query holding both conditions: a comma in the shorthand variant would be read as a selector list.
    expect(css).toMatch(/@media \(hover: none\), \(pointer: coarse\) \{\s*\.touch\\:opacity-100 \{\s*opacity: 100%;/);
    expect(css).not.toMatch(/\.touch\\:opacity-\d+ \(pointer/);
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.group-hover\\:opacity-100:is\(:where\(\.group\):hover \*\)/);
  });

  it("finds the hover-revealed controls it guards", () => {
    const literals = classLiterals().filter((literal) => !isNotAction(literal));
    expect(literals.length).toBeGreaterThanOrEqual(19);
  });

  it("gives every hover-revealed action a touch fallback", () => {
    const offenders = classLiterals()
      .filter((literal) => !isNotAction(literal))
      .flatMap((literal) => {
        const missing = missingTouchCounterparts(literal);
        return missing.length ? [`${literal.file}:${literal.line} needs touch:${missing.join(", touch:")}`] : [];
      });
    expect(offenders).toEqual([]);
  });

  it("reveals every hover-revealed action on keyboard focus", () => {
    const offenders = classLiterals()
      .filter((literal) => !isNotAction(literal) && /group-hover(?:\/[\w-]+)?:opacity-100/.test(literal.text))
      .filter((literal) => !revealsOnFocus(literal.text))
      .map((literal) => `${literal.file}:${literal.line}`);
    expect(offenders).toEqual([]);
  });

  it("keeps the not-an-action list current", () => {
    const literals = classLiterals();
    const stale = notActions.filter(
      (entry) => !literals.some((literal) => literal.file === entry.file && literal.text.includes(entry.snippet)),
    );
    expect(stale).toEqual([]);
  });
});
