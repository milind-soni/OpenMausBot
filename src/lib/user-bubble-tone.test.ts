import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrastRatio, mixSrgb, toOklch } from "./color-contrast";
import { MAUS_COLORS, MAUS_COLOR_NAMES } from "./mascot";
import { SKIN_IDS } from "./skins";
import { BUBBLE_TEXT_MIN, userBubbleStyle, userBubbleTone } from "./user-bubble-tone";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");

function declarations(body: string): Record<string, string> {
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

const theme = declarations(css.match(/@theme\s*\{([^}]*)\}/)?.[1] ?? "");
const skin = (id: string) => ({
  ...theme,
  ...declarations(css.match(new RegExp(`\\[data-skin="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? ""),
});

/** An ink token as it lands on a surface: the skins write some inks as #rrggbbaa. */
const over = (ink: string, surface: string) => (ink.length === 9 ? mixSrgb(ink.slice(0, 7), surface, parseInt(ink.slice(7), 16) / 255) : ink);

const rule = css.match(/\n\.user-bubble-colored\.user-bubble-colored \{([^}]*)\}/)?.[1] ?? "";
const tint = { light: Number(rule.match(/--bubble-tint:\s*(\d+)%/)?.[1]), dark: Number(css.match(/\.user-bubble-colored\.user-bubble-colored \{ --bubble-tint:\s*(\d+)%/)?.[1]) };

describe("a bot's flat fill", () => {
  it.each(MAUS_COLOR_NAMES)("gives %s a fill on the bot's hue whose ink reads at 4.5:1", (color) => {
    const tone = userBubbleTone(color);
    expect(tone.ink).toBe(color === "yellow" ? "#101410" : "#ffffff");
    expect(contrastRatio(tone.ink, tone.background)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN);
    if (tone.ink === "#ffffff" && contrastRatio("#ffffff", MAUS_COLORS[color]) >= BUBBLE_TEXT_MIN) expect(tone.background).toBe(MAUS_COLORS[color]);
  });

  it("keeps yellow bright with dark text instead of darkening it to olive", () => {
    expect(toOklch(userBubbleTone("yellow").background).l).toBeGreaterThan(toOklch(MAUS_COLORS.yellow).l);
  });
});

describe("the person's bubble in the bot's colour", () => {
  it("is a soft, flat tint of the bot's hue on the thread's surface, a little stronger in the dark", () => {
    expect(userBubbleStyle("purple")).toEqual({ "--bubble-hue": MAUS_COLORS.purple });
    expect(rule).toMatch(/--bubble-fill:\s*color-mix\(in srgb, var\(--bubble-hue\) var\(--bubble-tint\), var\(--color-app\)\)/);
    expect(rule).toMatch(/background-color:\s*var\(--bubble-fill\)/);
    expect(rule).not.toContain("gradient");
    expect(tint.light).toBeGreaterThanOrEqual(18);
    expect(tint.light).toBeLessThanOrEqual(22);
    expect(tint.dark).toBeGreaterThan(tint.light);
  });

  it("wears the skin's own ink, also where the skin's plain bubble is inverted", () => {
    for (const token of ["--color-ink", "--color-inset", "--color-danger", "--color-success"]) {
      expect(rule, token).toMatch(new RegExp(`${token}:\\s*inherit;`));
    }
    expect(rule).toMatch(/--color-bubble-user-ink:\s*var\(--color-ink\)/);
  });

  it.each(SKIN_IDS.flatMap((id) => MAUS_COLOR_NAMES.map((color) => [id, color] as const)))("reads at AA for %s × %s", (id, color) => {
    const tokens = skin(id);
    const fill = mixSrgb(MAUS_COLORS[color], tokens["--color-app"]!, tint[tokens["--code-color-scheme"] === "dark" ? "dark" : "light"] / 100);
    const ink = over(tokens["--color-ink"]!, fill);
    expect(contrastRatio(ink, fill), "body").toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN);
    const link = Number(rule.match(/--color-accent-text:\s*color-mix\(in srgb, var\(--color-accent\) (\d+)%, var\(--color-ink\)\)/)?.[1]);
    expect(contrastRatio(mixSrgb(tokens["--color-accent"]!, ink, link / 100), fill), "link").toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN);
    for (const quiet of ["--color-ink-secondary", "--color-ink-tertiary"]) {
      const share = Number(rule.match(new RegExp(`${quiet}:\\s*color-mix\\(in srgb, var\\(--color-ink\\) (\\d+)%, var\\(--bubble-fill\\)\\)`))?.[1]);
      expect(contrastRatio(mixSrgb(ink, fill, share / 100), fill), quiet).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN);
    }
  });
});
