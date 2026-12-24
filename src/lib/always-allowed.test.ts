import { describe, expect, it } from "vitest";

import { grantDetails } from "./always-allowed";

describe("grantDetails", () => {
  it("reads a saved tool grant: its name, the server and the AI it was given for", () => {
    expect(grantDetails("provider-tool:openrouter:browser:agent_browser_open:b0eafa43879180d7"))
      .toEqual({ kind: "tool", tool: "agent_browser_open", title: "Agent browser open", server: "browser", instance: "openrouter", fingerprint: "b0eafa43879180d7" });
    expect(grantDetails("provider-tool:openrouter:composio:COMPOSIO_MULTI_EXECUTE_TOOL:486d62ab5c1c4cd1"))
      .toEqual({ kind: "tool", tool: "COMPOSIO_MULTI_EXECUTE_TOOL", title: "Multi execute tool", server: "composio", instance: "openrouter", fingerprint: "486d62ab5c1c4cd1" });
  });

  it("keeps a tool name that holds a colon whole", () => {
    const key = "provider-tool:claude:notes:search:deep_dive:0123456789abcdef";
    expect(grantDetails(key)).toEqual({ kind: "other", title: key });
    expect(grantDetails(key, ["claude"]))
      .toEqual({ kind: "tool", tool: "search:deep_dive", title: "Search:deep dive", server: "notes", instance: "claude", fingerprint: "0123456789abcdef" });
  });

  it("keeps the verb of a tool whose server is not Composio, and never guesses an app's name", () => {
    expect(grantDetails("provider-tool:claude:files:DELETE_FILE:0123456789abcdef")).toMatchObject({ title: "Delete file" });
    expect(grantDetails("app-tool:ONE_DRIVE_DOWNLOAD_FILE")).toEqual({ kind: "app", title: "One drive download file" });
    expect(grantDetails("app-tool:GITHUB_GET_A_PULL_REQUEST")).toEqual({ kind: "app", title: "Github get a pull request" });
  });

  it("leaves anything it does not know as it is", () => {
    for (const key of ["shell.run", "provider-tool:openrouter:browser", "provider-tool:x:y:z:not-a-fingerprint", "app-tool:", ""]) {
      expect(grantDetails(key)).toEqual({ kind: "other", title: key });
    }
  });

  it("finds an instance id that contains a colon among the known ones", () => {
    const key = "provider-tool:team:ai:notes:search:0123456789abcdef";
    expect(grantDetails(key, ["team:ai", "claude"])).toEqual({ kind: "tool", tool: "search", title: "Search", server: "notes", instance: "team:ai", fingerprint: "0123456789abcdef" });
    expect(grantDetails(key, ["team", "team:ai"])).toEqual({ kind: "other", title: key });
    expect(grantDetails(key, [])).toEqual({ kind: "other", title: key });
  });

  it("shows the raw key when the boundary between the instance and the tool cannot be told", () => {
    const key = "provider-tool:team:ai:notes:search:0123456789abcdef";
    expect(grantDetails(key, ["claude"])).toEqual({ kind: "other", title: key });
  });
});
