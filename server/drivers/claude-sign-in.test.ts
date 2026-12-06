import { describe, expect, it } from "vitest";

import { claudeAccountFromInitialize, terminalLaunch } from "./claude-sign-in.ts";

describe("opening this computer's terminal on `claude auth login`", () => {
  const command = "(unset ANTHROPIC_API_KEY; '/opt/homebrew/bin/claude' 'auth' 'login')";

  it("asks Terminal to run it on macOS", () => {
    const launch = terminalLaunch(command, "darwin")!;
    expect(launch.command).toBe("osascript");
    expect(launch.args[1]).toBe(`tell application "Terminal"\nactivate\ndo script ${JSON.stringify(command)}\nend tell`);
  });

  it("hands a visible PowerShell the command on Windows, encoded so nothing is quoted twice", () => {
    const line = "& { $env:CLAUDE_CONFIG_DIR = 'C:\\Users\\a b\\.claude'; & 'claude.exe' 'auth' 'login' }";
    const launch = terminalLaunch(line, "win32")!;
    expect(launch.command).toBe("powershell.exe");
    const encoded = /'-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(launch.args.at(-1)!)![1]!;
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(line);
    expect(launch.args.at(-1)).toMatch(/^Start-Process powershell\.exe -ArgumentList '-NoExit',/);
  });

  it("uses the first terminal the Linux desktop has, and keeps it open after the command", () => {
    const launch = terminalLaunch(command, "linux", (program) => program === "gnome-terminal")!;
    expect(launch).toEqual({ command: "gnome-terminal", args: ["--", "sh", "-c", `${command}; exec "\${SHELL:-sh}"`] });
    expect(terminalLaunch(command, "linux", () => false)).toBeNull();
  });
});

describe("reading the account from the CLI's initialize answer", () => {
  it("reads a claude.ai login with its plan, a key, and a token from the environment", () => {
    expect(claudeAccountFromInitialize({ email: "a@example.com", subscriptionType: "max", tokenSource: "claude.ai", apiKeySource: "none", apiProvider: "firstParty" }))
      .toEqual({ authenticated: true, account: { email: "a@example.com", plan: "max" } });
    expect(claudeAccountFromInitialize({ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" }))
      .toEqual({ authenticated: true, account: { method: "api-key" } });
    expect(claudeAccountFromInitialize({ tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiKeySource: "none" }))
      .toEqual({ authenticated: true, account: { method: "token" } });
    expect(claudeAccountFromInitialize({ apiProvider: "bedrock" })).toEqual({ authenticated: true });
  });

  it("reads only a token source of none with no key, address or plan as signed out, and nothing as unknown", () => {
    expect(claudeAccountFromInitialize({ tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" })).toEqual({ authenticated: false });
    expect(claudeAccountFromInitialize(undefined)).toEqual({});
    expect(claudeAccountFromInitialize({ email: "bad\u0000@example.com", tokenSource: "claude.ai" })).toEqual({ authenticated: true });
  });
});
