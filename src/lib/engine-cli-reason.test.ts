import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import { localizedEngineCliReason } from "./engine-cli-reason";

afterEach(() => setLocale("en"));

describe("localizedEngineCliReason", () => {
  const english = "`kimi` CLI not found";

  it("shows the server's English when no code came with it", () => {
    setLocale("pt-br");
    expect(localizedEngineCliReason(english, undefined)).toBe(english);
  });

  it("shows the server's English for a code this app does not know", () => {
    setLocale("pt-br");
    expect(localizedEngineCliReason(english, { code: "cli-from-a-newer-server", params: { cli: "kimi" } } as never)).toBe(english);
  });

  it("translates a known code with its parameters", () => {
    setLocale("pt-br");
    expect(localizedEngineCliReason(english, { code: "cli-not-found", params: { cli: "kimi" } })).toBe("CLI `kimi` não encontrada");
    expect(localizedEngineCliReason("", { code: "cli-version-slow", params: { cli: "claude", seconds: 30 } })).toContain("30");
    setLocale("en");
    expect(localizedEngineCliReason("", { code: "cli-not-engine", params: { cli: "curl", engineName: "Cursor" } }))
      .toBe("`curl` is not Cursor's CLI: it answered --version as another program.");
  });
});
