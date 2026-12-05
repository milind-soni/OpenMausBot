import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SETTINGS_PLACES, type SettingsPlace } from "../../shared/settings-places.ts";
import { findPlaces, placePath, placesList } from "./places.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ARROW = " → ";

describe("places", () => {
  it("name a place by its path, with when only Advanced mode or one kind of place shows it", () => {
    expect(placePath("keys")).toBe("Settings → AI → Other services");
    expect(placePath("language")).toBe("Settings → General → Language (in Simple mode it is at Settings → This app → Language)");
    expect(placePath("send-key")).toBe("Settings → General → Send messages with (shown in Advanced mode; the switch is at the bottom of Settings)");
    expect(placesList()).not.toContain("appearance.advanced");
    expect(placePath("wifi")).toMatch(/\(only in the desktop app, on this computer's own page\)$/);
    // The move to My Cloud is a switch only someone with a My Cloud sees: a bot never sends a Team plan's owner to it.
    expect(placePath("move")).toMatch(/^Settings → Import & export → Move to My Cloud \(only in the desktop app, on this computer's own page; it is the switch "Keep this computer's bots on this computer", shown only with a My Cloud of the person's own;/);
    expect(placePath("move")).toContain("A Team plan's Cloud is a team, not My Cloud: there is no one-step move into it, and this computer's bots stay and keep working here.");
    expect(placePath("move")).toContain("Never suggest Import backup on a team's Cloud");
  });

  it("find a place by the person's words", () => {
    expect(findPlaces("api key")[0]).toBe("Settings → AI → Other services");
    expect(findPlaces("pair my phone")[0]).toMatch(/^Settings → Devices/);
    expect(findPlaces("connect gmail")[0]).toMatch(/^the Apps panel/);
    expect(findPlaces("zz")).toEqual([]);
  });

  it("list every place after how Settings opens", () => {
    const lines = placesList().split("\n");
    expect(lines[0]).toMatch(/^Settings opens from/);
    expect(lines).toHaveLength(SETTINGS_PLACES.length + 1);
  });
});

/** Every path a place's own path starts with, after "Settings → ", longest first. */
const REAL = [...new Set((SETTINGS_PLACES as readonly SettingsPlace[]).flatMap(({ path, simplePath }) => [path, simplePath ?? ""]).flatMap((path) => {
  if (!path.startsWith(`Settings${ARROW}`)) return [];
  const parts = path.slice(`Settings${ARROW}`.length).replace(/ \(.*\)$/, "").split(ARROW);
  return parts.map((_, index) => parts.slice(0, index + 1).join(ARROW));
}))].sort((a, b) => b.length - a.length);
/** Another app's settings named in our text: the system's, ChatGPT's, a provider's own site. */
const OTHER_APP = /(?:System|ChatGPT|Postiz (?:→|under)|Windows|macOS|iOS|Android|phone's|Chrome|Bot|bot's) $/;
/** A path naming another app's own settings, such as a project's API Keys "on composio.dev": the site ends the path's clause. */
const OTHER_SITE = /\bon (?:[a-z0-9-]+\.)+[a-z]{2,}$/i;
/** Our own servers' hosts: their Settings are ours, so the guard still checks the path. */
const OUR_SITE = /\bopenmausbot\.[a-z]{2,}\b/i;
/** The clause a menu path sits in, up to its first sentence end. */
const clauseOf = (rest: string) => (rest.split(/[.;!?](?=\s|["'”’]|$)/)[0] ?? rest).trim().replace(/["'”’]+$/u, "");
/** Where people and bots read our words: code, skills, and the English catalog (its translations follow it). */
const SCANNED = ["server", "shared", "packages/phone-protocol/src", "skills", "electron", "src"];
const SOURCE = /\.(?:ts|tsx|mjs|md)$|(?:^|\/)en\.json$/;
const TEST = /\.(?:test|node-test|dom\.test|e2e\.test)\.[cm]?[jt]sx?$|\/testing\/|\.test\.tsx?$/;
/** The ways our text draws a menu path. */
const SEPARATOR = / (?:→|->|›|>) /g;

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "node_modules") yield* sources(path); } else if (SOURCE.test(path) && !TEST.test(path)) yield path;
  }
}

/** A "Settings → …" (or "›", ">", "->") in text a bot or a person reads whose whole path is no real place. A `{name}`
 * the app fills in is read as a place it names. */
function inventedPaths(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(?:\/\/|\/?\*)/.test(line)) continue;
    for (const match of line.matchAll(/\bSettings (?:→|->|›|>) /g)) {
      if (OTHER_APP.test(line.slice(0, match.index))) continue;
      const rest = line.slice(match.index + match[0].length).replace(SEPARATOR, ARROW);
      const clause = clauseOf(rest);
      if (/^\{\w+\}/.test(rest) || (OTHER_SITE.test(clause) && !OUR_SITE.test(clause))) continue;
      const hit = REAL.find((path) => rest.startsWith(path) && !/^[\p{L}\p{N}]/u.test(rest.slice(path.length)));
      if (!hit || rest.slice(hit.length).startsWith(ARROW)) found.push(`Settings → ${rest.slice(0, 60)}`);
    }
  }
  return found;
}

describe("menu paths in our own text", () => {
  it("tell a stale path from a real one", () => {
    expect(inventedPaths('"Add it in Settings → API keys."')).toEqual(["Settings → API keys.\""]);
    expect(inventedPaths('"Sign in again in Settings → AI to keep using it."')).toEqual([]);
    expect(inventedPaths('"open Settings → Devices → Private network → Let my other computers connect in MausBot"')).toEqual([]);
    expect(inventedPaths('"or a project key from Settings → API Keys of a project on composio.dev."')).toEqual([]);
    expect(inventedPaths('"or a project key from Settings → API Keys of a project on composio.dev"')).toEqual([]);
    expect(inventedPaths('"open Settings → API keys. Later, on composio.dev."')).not.toEqual([]);
    expect(inventedPaths('"from Settings → API Keys on c-7f3a9c.openmausbot.com."')).not.toEqual([]);
    expect(inventedPaths('"open Settings → AI → API keys"')).toEqual(["Settings → AI → API keys\""]);
    expect(inventedPaths('"in System Settings → Privacy & Security"')).toEqual([]);
    expect(inventedPaths("// Settings → Computers, a comment only")).toEqual([]);
    expect(inventedPaths('"turn it on in Settings > MausBot Cloud (Advanced mode)"')).toEqual(["Settings → MausBot Cloud (Advanced mode)\""]);
    expect(inventedPaths('"Settings › Desktops & browser › Built-in browser"')).toEqual([]);
    expect(inventedPaths('"open Settings → {section} and choose {open}"')).toEqual([]);
    expect(inventedPaths('  "call.live.needsKey": "Add it in Settings → API keys.",')).toEqual(["Settings → API keys.\","]);
  });

  it("name only places Settings has, so a bot never sends the person to a menu that does not exist", () => {
    const invented = SCANNED.flatMap((dir) => [...sources(join(ROOT, dir))].flatMap((path) =>
      inventedPaths(readFileSync(path, "utf8")).map((found) => `${relative(ROOT, path)}: ${found}`)));
    expect(invented).toEqual([]);
  });
});
