import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contextWindowFor } from "../context-budget.ts";
import { foldBackstop } from "../host/conversation-compaction.ts";
import { autoCompactWindow } from "./claude.ts";
import { accountCompactWindow } from "./claude-account-window.ts";
import { endpointModelCatalog } from "./claude-model-extras.ts";

it.each(["claude/claude-haiku-5-5[1m]", "claude/claude-sonnet-5-5[1m]", "claude-haiku-5-5[1m]"])(
  "folds a non-Opus [1m] Claude model below the 200K window Claude Code compacts at (%s)", (model) => {
    const nativeCompactAt = Number(autoCompactWindow({}, model));
    expect(nativeCompactAt).toBe(200_000);
    expect(foldBackstop(contextWindowFor(model, endpointModelCatalog([model]) ?? undefined), nativeCompactAt)).toBe(190_000);
  });

it("reads a gateway model's window from its catalog instead of the 128K default", () => {
  const model = "workbuddy/deepseek-v4.1-flash[1m]";
  expect(contextWindowFor(model, endpointModelCatalog([model]) ?? undefined)).toBe(128_000);
  expect(contextWindowFor(model, endpointModelCatalog([model], { [model]: 1_000_000 }) ?? undefined)).toBe(1_000_000);
});

it("compacts native Opus 5.6 at 1M without changing gateway or explicit limits", () => {
  const model = "claude-opus-5-6";
  expect(autoCompactWindow({}, model)).toBe("1000000");
  expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "150000" }, model)).toBe("150000");
  expect(autoCompactWindow({ ANTHROPIC_BASE_URL: "https://gateway.invalid" }, model)).toBe("200000");
  expect(autoCompactWindow({}, "gateway/claude-opus-5-6")).toBe("200000");
});

it("uses the selected Claude account for the host fold window", () => {
  const parent = { ANTHROPIC_BASE_URL: "https://gateway.invalid" };
  const config = { configDir: "/separate" }, model = "claude-opus-5-6";
  expect(accountCompactWindow({}, model, parent)).toBe("200000");
  expect(accountCompactWindow({ config }, model, parent)).toBe("1000000");
  expect(accountCompactWindow({ config, environment: parent }, model, parent)).toBe("200000");
  expect(accountCompactWindow({ config, environment: { OMB_CLAUDE_AUTOCOMPACT: "off" } }, model, parent)).toBeNull();
});

it("folds at 190K when the selected account sets a gateway in settings.json", () => {
  const configDir = mkdtempSync(join(tmpdir(), "compact-"));
  try {
    const model = "claude-opus-5-6", config = { configDir };
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.invalid" } }));
    const inherited = { OMB_CLAUDE_INHERIT_USER_CONFIG: "1" };
    expect(accountCompactWindow({ config }, model, inherited)).toBe("200000");
    expect(accountCompactWindow({ config, environment: { OMB_CLAUDE_AUTOCOMPACT: "150000" } }, model, inherited)).toBe("150000");
    const at = Number(accountCompactWindow({ config }, model, {}));
    expect(foldBackstop(1_000_000, at)).toBe(190_000);
    expect(accountCompactWindow({ config, environment: { OMB_CLAUDE_AUTOCOMPACT: "150000" } }, model, {})).toBe("150000");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
