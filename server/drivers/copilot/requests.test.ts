import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { permissionAnswer, permissionCard, permissionOptions } from "./requests.ts";

const CWD = resolve("/work");
type Arguments = Parameters<typeof permissionCard>;

const card = (promptRequest?: object, request: object = {}, invocation: object = {}) =>
  permissionCard({ kind: "shell", ...request } as Arguments[0], { sessionId: "s", promptRequest, ...invocation } as Arguments[1], { cwd: CWD, mcpServerName: (name) => name });
const forTheChat = (promptRequest: object) => permissionAnswer(card(promptRequest), "allow_always");

describe("the card for what Copilot asks to do", () => {
  it("shows a command that reaches outside the folder with the places it reaches, and remembers only those", () => {
    const hosts = resolve("/etc/hosts"), etc = resolve("/etc");
    const asked = { kind: "path", accessKind: "shell", paths: [hosts], fullCommandText: "cat /etc/hosts", readOnlyDirectories: [etc] };
    expect(card(asked).toolCall).toMatchObject({ kind: "execute", title: "cat /etc/hosts", rawInput: { command: "cat /etc/hosts", justification: `Outside this workspace\n${hosts}` } });
    expect(forTheChat(asked)).toEqual({ kind: "approve-read-only-for-session", directories: [etc] });
  });

  it("names files by their full path, and tells reading from writing", () => {
    const file = resolve(CWD, "src/a.ts"), outside = [resolve(CWD, "../b.ts"), resolve(CWD, "../c.ts")];
    expect(card({ kind: "write", fileName: "src/a.ts" }).toolCall).toMatchObject({ kind: "edit", title: file, rawInput: { path: file }, locations: [{ path: file }] });
    expect(card({ kind: "path", accessKind: "write", paths: ["../b.ts", "../c.ts"] }).toolCall).toMatchObject({ kind: "edit", title: outside.join(", "), rawInput: { paths: outside } });
    expect(card({ kind: "path", accessKind: "read", paths: ["../b.ts"] }).toolCall).toMatchObject({ kind: "read", title: outside[0], rawInput: { path: outside[0] } });
  });

  it("shows where a page was redirected from, and remembers its site", () => {
    const asked = { kind: "url", url: "https://docs.example.com/a?b", redirectedFrom: "http://example.com" };
    expect(card(asked)).toMatchObject({ text: "Open https://docs.example.com/a?b\nRedirected from http://example.com", toolCall: { kind: "fetch" } });
    expect(forTheChat(asked)).toEqual({ kind: "approve-for-session", domain: "docs.example.com" });
  });

  it("says that a command leaves the sandbox, and why", () => {
    const asked = { kind: "commands", fullCommandText: "make install", commandIdentifiers: ["make"], canOfferSessionApproval: true, intention: "Install it" };
    expect(card(asked, { requestSandboxBypass: true, requestSandboxBypassReason: "It writes to /usr." }).toolCall.rawInput)
      .toEqual({ command: "make install", dangerouslyDisableSandbox: true, justification: "Runs outside the sandbox. It writes to /usr.\nInstall it" });
    expect(card(asked).toolCall.rawInput).toEqual({ command: "make install", justification: "Install it" });
  });

  it("offers to remember nothing that a person has to decide each time", () => {
    const asked = { kind: "commands", fullCommandText: "deploy", commandIdentifiers: ["deploy"], canOfferSessionApproval: true };
    const offered = (...more: object[]) => permissionOptions(card(asked, ...more)).map(({ optionId }) => optionId);
    expect(offered()).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(offered({}, { requiresHumanApproval: true })).toEqual(["allow_once", "reject_once"]);
    expect(offered({}, { hostAutoApprovalAllowed: false, canAcceptAssistedApproval: true })).toEqual(["allow_once", "reject_once"]);
    // Copilot says itself which commands it cannot remember.
    expect(permissionOptions(card({ ...asked, canOfferSessionApproval: false })).map(({ optionId }) => optionId)).toEqual(["allow_once", "reject_once"]);
  });

  it("names the command of a request Copilot puts no words to, for the list of commands never to run", () => {
    const reboot = { kind: "execute", title: "sudo reboot", rawInput: { command: "sudo reboot" } };
    expect(card(undefined, { fullCommandText: "sudo reboot" }).toolCall).toMatchObject(reboot);
    expect(card({ kind: "path", accessKind: "shell", paths: ["/sbin"] }, { fullCommandText: "sudo reboot" }).toolCall).toMatchObject(reboot);
  });

  it("tells OpenMausBot when Copilot's own reviewer is for it, unless only a person may decide", () => {
    const marked = (invocation: object) => card({ kind: "memory", fact: "Uses tabs" }, {}, invocation).toolCall._meta;
    expect(marked({ canAcceptAssistedApproval: true })).toEqual({ copilot: { reviewed: true } });
    expect(marked({})).toBeUndefined();
    expect(marked({ canAcceptAssistedApproval: true, requiresHumanApproval: true })).toBeUndefined();
  });

  it("shows a tool of Copilot's own with its input, and remembers that tool", () => {
    const asked = { kind: "custom-tool", toolName: "deploy_preview", toolDescription: "Puts a preview online", args: { branch: "main" } };
    expect(card(asked).toolCall).toMatchObject({ title: "deploy_preview", rawInput: { branch: "main" } });
    expect(forTheChat(asked)).toMatchObject({ kind: "approve-for-session", approval: { kind: "custom-tool", toolName: "deploy_preview" } });
  });

  it.each([
    [{ kind: "hook", toolName: "bash", hookMessage: "Policy" }, "Copilot hook on bash"],
    [{ kind: "workflow", operation: "run", name: "release", description: "Ships it" }, "Run Copilot workflow release"],
    [{ kind: "extension-management", operation: "install", extensionName: "linter" }, "Copilot extension install linter"],
    [{ kind: "extension-launch", extensionName: "linter" }, "Start Copilot extension linter"],
    [{ kind: "extension-env-access", extensionName: "linter", environmentVariables: ["TOKEN"] }, "Share environment variables with Copilot extension linter"],
    [{ kind: "memory", fact: "Uses tabs" }, "Remember: Uses tabs"],
    [{ kind: "of a later Copilot" }, "GitHub Copilot asks for permission"],
  ])("has a title for %o", (asked, title) => {
    expect(card(asked, { kind: "other" })).toMatchObject({ toolCall: { title }, text: expect.stringContaining(title) });
  });
});
