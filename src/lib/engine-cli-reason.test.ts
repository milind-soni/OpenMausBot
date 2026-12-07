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

  it("passes the test-cli parameters through to the translated message", () => {
    expect(localizedEngineCliReason("", { code: "cli-test-output-limit", params: { cli: "codex", kilobytes: 64 } }))
      .toBe("`codex` produced more than 64 KiB of output during its version check. Run it with --version on the server, then try again.");
    expect(localizedEngineCliReason("", { code: "cli-test-exit-error", params: { cli: "codex", exitCode: "7", detail: "bad version detail" } }))
      .toBe("`codex` exited with error 7 during its version check. Details: bad version detail");
  });
});
