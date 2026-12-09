/** Style variable name and the CSS it takes from the app's skin tokens. */
export const APP_THEME_VARIABLES: ReadonlyArray<readonly [string, string]> = [
  ["--color-background-primary", "var(--color-composer)"],
  ["--color-background-secondary", "var(--color-inset)"],
  ["--color-background-tertiary", "color-mix(in srgb, var(--color-ink) 7%, var(--color-composer))"],
  ["--color-background-inverse", "var(--color-ink)"],
  ["--color-background-ghost", "transparent"],
  ["--color-background-info", "color-mix(in srgb, var(--color-accent) 13%, var(--color-composer))"],
  ["--color-background-danger", "color-mix(in srgb, var(--color-danger) 13%, var(--color-composer))"],
  ["--color-background-success", "color-mix(in srgb, var(--color-success) 13%, var(--color-composer))"],
  ["--color-background-warning", "color-mix(in srgb, var(--color-warning) 13%, var(--color-composer))"],
  ["--color-background-disabled", "color-mix(in srgb, var(--color-ink) 5%, var(--color-composer))"],
  ["--color-text-primary", "var(--color-ink)"],
  ["--color-text-secondary", "var(--color-ink-secondary)"],
  ["--color-text-tertiary", "var(--color-ink-tertiary)"],
  ["--color-text-inverse", "var(--color-app)"],
  ["--color-text-info", "var(--color-accent-text)"],
  ["--color-text-danger", "var(--color-danger)"],
  ["--color-text-success", "var(--color-success)"],
  ["--color-text-warning", "var(--color-warning)"],
  ["--color-text-disabled", "var(--color-ink-tertiary)"],
  ["--color-text-ghost", "var(--color-ink-tertiary)"],
  // Lines are a tint of the ink over the card, not the skin's hairline: the
  // dark skins' hairline is within a few steps of their card and vanishes there.
  ["--color-border-primary", "color-mix(in srgb, var(--color-ink) 20%, var(--color-composer))"],
  ["--color-border-secondary", "color-mix(in srgb, var(--color-ink) 13%, var(--color-composer))"],
  ["--color-border-tertiary", "color-mix(in srgb, var(--color-ink) 8%, var(--color-composer))"],
  ["--color-border-inverse", "var(--color-app)"],
  ["--color-border-ghost", "transparent"],
  ["--color-border-info", "var(--color-accent-border)"],
  ["--color-border-danger", "var(--color-danger)"],
  ["--color-border-success", "var(--color-success)"],
  ["--color-border-warning", "var(--color-warning)"],
  ["--color-border-disabled", "color-mix(in srgb, var(--color-ink) 10%, var(--color-composer))"],
  ["--color-ring-primary", "var(--color-focus)"],
  ["--color-ring-secondary", "color-mix(in srgb, var(--color-ink) 20%, var(--color-composer))"],
  ["--color-ring-inverse", "var(--color-app)"],
  ["--color-ring-info", "var(--color-accent)"],
  ["--color-ring-danger", "var(--color-danger)"],
  ["--color-ring-success", "var(--color-success)"],
  ["--color-ring-warning", "var(--color-warning)"],
  ["--font-sans", "var(--font-sans)"],
  ["--font-mono", "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"],
  ["--font-weight-normal", "400"],
  ["--font-weight-medium", "500"],
  ["--font-weight-semibold", "600"],
  ["--font-weight-bold", "700"],
  ["--font-text-xs-size", "12px"], ["--font-text-xs-line-height", "16px"],
  ["--font-text-sm-size", "13px"], ["--font-text-sm-line-height", "18px"],
  ["--font-text-md-size", "14px"], ["--font-text-md-line-height", "20px"],
  ["--font-text-lg-size", "16px"], ["--font-text-lg-line-height", "22px"],
  ["--font-heading-xs-size", "14px"], ["--font-heading-xs-line-height", "20px"],
  ["--font-heading-sm-size", "15px"], ["--font-heading-sm-line-height", "22px"],
  ["--font-heading-md-size", "17px"], ["--font-heading-md-line-height", "24px"],
  ["--font-heading-lg-size", "20px"], ["--font-heading-lg-line-height", "28px"],
  ["--font-heading-xl-size", "24px"], ["--font-heading-xl-line-height", "32px"],
  ["--font-heading-2xl-size", "28px"], ["--font-heading-2xl-line-height", "36px"],
  ["--font-heading-3xl-size", "32px"], ["--font-heading-3xl-line-height", "40px"],
  ["--border-radius-xs", "4px"],
  ["--border-radius-sm", "8px"],
  ["--border-radius-md", "12px"],
  ["--border-radius-lg", "16px"],
  ["--border-radius-xl", "24px"],
  ["--border-radius-full", "9999px"],
  ["--border-width-regular", "1px"],
  ["--shadow-hairline", "0 0 0 1px color-mix(in srgb, var(--color-ink) 20%, var(--color-composer))"],
  ["--shadow-sm", "0 1px 2px rgb(0 0 0 / 0.08)"],
  ["--shadow-md", "0 4px 12px rgb(0 0 0 / 0.12)"],
  ["--shadow-lg", "0 12px 32px rgb(0 0 0 / 0.16)"],
];

/** A page that sits in the reply paints on the chat's own ground, not on a card: its lines and quiet fills are mixed
 * against that ground too, so a custom theme whose ground differs from its card keeps them visible. */
export const APP_ON_CHAT_VARIABLES: ReadonlyArray<readonly [string, string]> = [
  ["--color-background-primary", "var(--color-app)"],
  ["--color-background-tertiary", "color-mix(in srgb, var(--color-ink) 7%, var(--color-app))"],
  ["--color-background-disabled", "color-mix(in srgb, var(--color-ink) 5%, var(--color-app))"],
  ["--color-border-primary", "color-mix(in srgb, var(--color-ink) 20%, var(--color-app))"],
  ["--color-border-secondary", "color-mix(in srgb, var(--color-ink) 13%, var(--color-app))"],
  ["--color-border-tertiary", "color-mix(in srgb, var(--color-ink) 8%, var(--color-app))"],
  ["--color-border-disabled", "color-mix(in srgb, var(--color-ink) 10%, var(--color-app))"],
  ["--color-ring-secondary", "color-mix(in srgb, var(--color-ink) 20%, var(--color-app))"],
  ["--shadow-hairline", "0 0 0 1px color-mix(in srgb, var(--color-ink) 20%, var(--color-app))"],
];

/** Midnight and Daylight, the skins a dark and a light system get, as the renderer's styles.css defines them. */
export const STOCK_SKIN_TOKENS = {
  dark: {
    "--color-app": "#121212", "--color-composer": "#1f1f1f", "--color-inset": "#1b1b1b",
    "--color-ink": "#f5f5f5", "--color-ink-secondary": "#f5f5f5a8", "--color-ink-tertiary": "#f5f5f591",
    "--color-accent": "#1084fe", "--color-accent-border": "#459ffe", "--color-accent-text": "#7fc0ff", "--color-focus": "#459ffe",
    "--color-success": "#38d591", "--color-danger": "#ff5667", "--color-warning": "#ff9800",
    "--font-sans": "\"Geist Variable\", -apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, sans-serif",
  },
  light: {
    "--color-app": "#fcfcfc", "--color-composer": "#ffffff", "--color-inset": "#e9e9e9",
    "--color-ink": "#1c1c1c", "--color-ink-secondary": "#1c1c1cad", "--color-ink-tertiary": "#1c1c1ca6",
    "--color-accent": "#126fd4", "--color-accent-border": "#1680f3", "--color-accent-text": "#0b69cc", "--color-focus": "#0b6dd3",
    "--color-success": "#007a44", "--color-danger": "#cd2834", "--color-warning": "#9c5b00",
    "--font-sans": "\"Geist Variable\", -apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, sans-serif",
  },
} as const satisfies Record<"dark" | "light", Record<string, string>>;

const TOKEN = /var\((--[\w-]+)\)/g;

/** Each variable with its skin tokens filled in; one whose token `lookup` does not know is left out, so the page's own
 * default applies. */
export function resolveThemeVariables(
  lookup: (token: string) => string,
  table: ReadonlyArray<readonly [string, string]> = APP_THEME_VARIABLES,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, css] of table) {
    let missing = false;
    const value = css.replace(TOKEN, (_whole, token: string) => {
      const resolved = lookup(token).trim();
      if (!resolved) missing = true;
      return resolved;
    });
    if (!missing) out[name] = value.replace(/\s+/g, " ").trim();
  }
  return out;
}
