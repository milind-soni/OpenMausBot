// A phone's key save goes through the desktop's own credential:set path; the harness guards the same set of providers
// when the phone reaches it directly (the standalone companion), so the two lists must not drift.
import { describe, expect, it } from "vitest";

import { isPhoneKeyPatch, PROVIDER_KEY_KINDS } from "../server/provider-key-check.ts";
import { CREDENTIAL_PATCH, phoneKeyCredential, serveCredentialSaves } from "./credential-patch.mjs";

describe("a phone's config write as a credential:set call", () => {
  it.each([
    [{ hindsight: { key: "fixture" } }, { name: "hindsightApiKey", value: "fixture", options: undefined }],
    [{ hindsight: { key: "" } }, { name: "hindsightApiKey", value: "", options: undefined }],
    [{ mistral: { key: "k" } }, { name: "mistralApiKey", value: "k", options: undefined }],
    [{ openai: { key: "" } }, { name: "openaiApiKey", value: "", options: undefined }],
    [{ anthropic: { key: "k", everyClaudeBot: false } }, { name: "anthropicApiKey", value: "k", options: { everyClaudeBot: false } }],
    [{ deepseek: { key: "k" } }, { name: "deepseekApiKey", value: "k", options: undefined }],
    [{ opencodeGo: { apiKey: "k" } }, { name: "opencodeGoApiKey", value: "k", options: undefined }],
    [{ treg: { key: "k" } }, { name: "tregApiKey", value: "k", options: undefined }],
    [{ postiz: { key: "k" } }, { name: "postizApiKey", value: "k", options: undefined }],
    [{ openaiCompat: { key: "k" } }, { name: "openaiCompatApiKey", value: "k", options: undefined }],
    [{ openaiCompat: { key: "k", url: "https://llm.example.test/v1", model: "m" } },
      { name: "openaiCompatApiKey", value: "k", options: { url: "https://llm.example.test/v1", model: "m" } }],
  ])("maps %j", (patch, credential) => {
    expect(phoneKeyCredential(patch)).toEqual(credential);
  });

  it.each([
    { deepseek: { key: "k" } },
    { opencodeGo: { apiKey: "k" } },
    { openaiCompat: { key: "k", url: "https://llm.example.test/v1", model: "m" } },
    { openaiCompat: { key: "k", model: "m" } },
  ])("saves exactly the patch the phone sent for %j, as the harness takes it from a phone", (patch) => {
    const credential = phoneKeyCredential(patch);
    expect(isPhoneKeyPatch(patch)).toBe(true);
    expect(CREDENTIAL_PATCH[credential.name](credential.value, credential.options)).toEqual(patch);
  });

  it("refuses anything but one phone-settable provider's key", () => {
    for (const patch of [
      null, "k", [], {},
      { composio: { apiKey: "k" } },
      { postiz: { key: "k", url: "https://postiz.example.test" } },
      { opencodeGo: { key: "k" } },
      { openaiCompat: { key: "k", url: "http://192.168.1.5:8080/v1" } },
      { openaiCompat: { key: "k", url: "https://user@llm.example.test/v1" } },
      { openaiCompat: { key: " ", url: "https://llm.example.test/v1" } },
      { openaiCompat: { url: "https://llm.example.test/v1" } },
      { openaiCompat: { key: "k", headers: { "x-a": "b" } } },
      { openaiCompat: { key: "k", model: 5 } },
      { openai: { key: "k", url: "http://elsewhere.test/v1" } },
      { mistral: { key: "k", everyClaudeBot: true } },
      { anthropic: { key: "k", everyClaudeBot: "no" } },
      { anthropic: { everyClaudeBot: false } },
      { mistral: {} },
      { mistral: { key: 5 } },
      { mistral: "k" },
      { mistral: { key: "k" }, openai: { key: "k" } },
      { mistral: { key: "k" }, signIn: { admins: [] } },
      JSON.parse('{"__proto__": {"key": "k"}}'),
      { toString: { key: "k" } },
    ]) expect(phoneKeyCredential(patch), JSON.stringify(patch)).toBeNull();
  });

  it("requires desktop storage for Hindsight and matches the harness for other providers", () => {
    const sections = new Set([...PROVIDER_KEY_KINDS, ...Object.values(CREDENTIAL_PATCH).map((patchFor) => Object.keys(patchFor("k"))[0])]);
    for (const section of sections) {
      const patch = { [section]: { key: "k" } };
      const credential = phoneKeyCredential(patch);
      if (section === "hindsight") {
        expect(isPhoneKeyPatch(patch)).toBe(false);
        expect(credential?.name).toBe("hindsightApiKey");
      } else expect(credential !== null, section).toBe(isPhoneKeyPatch(patch));
      if (credential) expect(CREDENTIAL_PATCH[credential.name](credential.value, credential.options), section).toEqual(patch);
    }
    const anthropic = { anthropic: { key: "k", everyClaudeBot: false } };
    const credential = phoneKeyCredential(anthropic);
    expect(CREDENTIAL_PATCH[credential.name](credential.value, credential.options)).toEqual(anthropic);
  });
});

describe("the phone's key save", () => {
  const phoneSaver = (save) => {
    let saver;
    serveCredentialSaves({ ipcMain: { handle: () => {} }, localOnly: (_name, handler) => handler, setPhoneSaver: (fn) => { saver = fn; }, save });
    return saver;
  };

  it("takes the desktop's own save and answers 200 with its body", async () => {
    const calls = [];
    const saver = phoneSaver(async (...args) => { calls.push(args); return { mistral: { configured: true } }; });
    expect(await saver({ mistral: { key: "k" } })).toEqual({ status: 200, body: { mistral: { configured: true } } });
    expect(calls).toEqual([["mistralApiKey", "k", undefined]]);
  });

  it("refuses any other setting without saving", async () => {
    let saved = false;
    const saver = phoneSaver(async () => { saved = true; });
    expect(await saver({ signIn: { admins: ["x@y.z"] } })).toMatchObject({ status: 403 });
    expect(saved).toBe(false);
  });

  it("passes on the harness's status when the save fails, else 503", async () => {
    expect(await phoneSaver(async () => { throw Object.assign(new Error("That key was rejected."), { status: 422 }); })({ openai: { key: "k" } }))
      .toEqual({ status: 422, body: { error: "That key was rejected." } });
    expect(await phoneSaver(async () => { throw new Error("The embedded bot server is unavailable"); })({ openai: { key: "k" } }))
      .toEqual({ status: 503, body: { error: "The embedded bot server is unavailable" } });
  });

  it("still serves the desktop's own credential:set", async () => {
    const handlers = {};
    serveCredentialSaves({ ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, localOnly: (_name, handler) => handler, setPhoneSaver: () => {}, save: async (...args) => args });
    expect(await handlers["credential:set"]({}, "openaiApiKey", "k", { everyClaudeBot: false })).toEqual(["openaiApiKey", "k", { everyClaudeBot: false }]);
  });
});
