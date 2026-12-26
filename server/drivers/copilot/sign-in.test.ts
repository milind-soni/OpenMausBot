// What the engine process prints during a sign-in, and what of it may become a link.
import { describe, expect, it } from "vitest";
import { deviceSignInLink, deviceSignInPrompt, isDeviceSignInCode } from "../../../shared/device-sign-in.ts";

const PAGE = "https://github.com/login/device", CODE = "ABCD-1234";
const printed = (page: string, code = CODE) => `To authenticate, visit ${page} and enter code ${code}\n`;

describe("GitHub Copilot device prompt", () => {
  it.each([PAGE, "https://octo-corp.ghe.com/login/device"])("reads the page and the code from the one line that has both: %s", (page) => {
    expect(deviceSignInPrompt("copilot", printed(page))).toEqual({ authorizationUrl: page, userCode: CODE });
  });

  it("waits for the line to arrive whole", () => {
    expect(deviceSignInPrompt("copilot", printed(PAGE).trimEnd())).toBeNull();
  });

  it.each([
    "http://github.com/login/device",
    "https://github.com.evil.test/login/device",
    "https://evilgithub.com/login/device",
    "https://gist.github.com/login/device",
    "https://user@github.com/login/device",
    "https://github.com:8443/login/device",
    "https://github.com/login/device#token",
    "https://github.com/login/device?user_code=ABCD-1234",
    "https://github.com/login/oauth/authorize",
    "https://ghe.com/login/device",
    "https://a.b.ghe.com/login/device",
  ])("never turns another page into a sign-in link: %s", (page) => {
    expect(deviceSignInPrompt("copilot", printed(page))).toBeNull();
    expect(deviceSignInLink("copilot", page, CODE)).toBeNull();
  });

  it("knows a code from other output", () => {
    expect(isDeviceSignInCode("copilot", CODE)).toBe(true);
    for (const other of ["manually.", "ABCD1234", "abcd-1234", "gho_FIXTURE", ""]) expect(isDeviceSignInCode("copilot", other)).toBe(false);
    expect(deviceSignInPrompt("copilot", printed(PAGE, "not-a-code"))).toBeNull();
  });
});
