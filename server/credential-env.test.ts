import { describe, expect, it } from "vitest";
import { PROVIDER_CREDENTIAL_ENV, stripCredentialEnv, stripWorkspaceCredentialEnv } from "./credential-env.ts";

describe("credential env strippers", () => {
  it("drop a secret in every spelling a copied Windows environment can keep", () => {
    const env: Record<string, string | undefined> = { openai_api_key: "a", Anthropic_Api_Key: "b", ANTHROPIC_API_KEY: "c", PATH: "/bin", openai_api_key_hint: "kept" };
    stripCredentialEnv(env, PROVIDER_CREDENTIAL_ENV);
    expect(env).toEqual({ PATH: "/bin", openai_api_key_hint: "kept" });
  });

  it("keep only the exact spelling of an allowed name", () => {
    const env: Record<string, string | undefined> = { GEMINI_API_KEY: "own", gemini_api_key: "inherited", xai_api_key: "x" };
    stripCredentialEnv(env, ["GEMINI_API_KEY", "XAI_API_KEY"], new Set(["GEMINI_API_KEY"]));
    expect(env).toEqual({ GEMINI_API_KEY: "own" });
  });

  it("workspace credentials go in any casing, control-plane ones as before", () => {
    const env: Record<string, string | undefined> = { Xai_Api_Key: "x", omb_openrouter_api_key: "o", omb_cloud_ai_token: "t", HOME: "/h" };
    stripWorkspaceCredentialEnv(env);
    expect(env).toEqual({ HOME: "/h" });
  });
});
