import { describe, expect, it } from "vitest";

import { PLUGIN_RPC_METHODS, UI_PLUGIN_RPC_METHODS } from "../packages/phone-protocol/src/app-rpc.ts";
import { isUiInterfaceLayout, parsePluginLayout, pluginLayoutId } from "../packages/phone-protocol/src/wire.ts";
import {
  isSafePluginRelativePath,
  parseUiPluginManifest,
  pluginConnectorSlugs,
  pluginHasUse,
} from "./ui-plugins.ts";

describe("ui interface plugin layout ids", () => {
  it("accepts built-in layouts and plugin:<id> layouts while rejecting invalid ids", () => {
    expect(isUiInterfaceLayout("dashboard")).toBe(true);
    expect(isUiInterfaceLayout("plugin:notion")).toBe(true);
    expect(isUiInterfaceLayout(pluginLayoutId("obsidian-vault"))).toBe(true);
    expect(parsePluginLayout("plugin:obsidian-vault")).toBe("obsidian-vault");
    expect(parsePluginLayout("dashboard")).toBeNull();
    expect(parsePluginLayout("plugin:")).toBeNull();
    expect(parsePluginLayout("plugin:../evil")).toBeNull();
    expect(parsePluginLayout("plugin:Notion")).toBeNull();
    expect(isUiInterfaceLayout("plugin:../evil")).toBe(false);
    expect(isUiInterfaceLayout("unknown")).toBe(false);
  });

  it("exposes connector and photo-frame RPC methods alongside page RPC methods", () => {
    expect(PLUGIN_RPC_METHODS).toEqual(["mausbot/connector/accounts", "mausbot/connector/call", "mausbot/photo-frame/request"]);
    expect(UI_PLUGIN_RPC_METHODS).toContain("mausbot/state/get");
    expect(UI_PLUGIN_RPC_METHODS).toContain("mausbot/connector/call");
    expect(UI_PLUGIN_RPC_METHODS).toContain("mausbot/photo-frame/request");
  });
});

describe("ui plugin manifest parsing", () => {
  it("parses a valid Vite/React plugin manifest", () => {
    const parsed = parseUiPluginManifest({
      v: 1,
      id: "notion",
      version: "0.1.0",
      name: "Notion",
      description: "Display and browse a Notion page.",
      entry: "dist/index.html",
      icon: "icon.svg",
      requires: { apps: ["notion"] },
      uses: ["state", "connector:notion"],
      network: { resourceDomains: ["https://images.unsplash.com"] },
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        v: 1,
        id: "notion",
        version: "0.1.0",
        name: "Notion",
        description: "Display and browse a Notion page.",
        entry: "dist/index.html",
        icon: "icon.svg",
        requires: { apps: ["notion"] },
        uses: ["state", "connector:notion"],
        network: { resourceDomains: ["https://images.unsplash.com"] },
      },
    });
    if (parsed.ok) {
      expect(pluginConnectorSlugs(parsed.value.uses)).toEqual(["notion"]);
      expect(pluginHasUse(parsed.value.uses, "state")).toBe(true);
      expect(pluginHasUse(parsed.value.uses, "connector:notion")).toBe(true);
      expect(pluginHasUse(parsed.value.uses, "connector:gmail")).toBe(false);
    }
  });

  it("rejects traversal paths, bad versions, and unknown capabilities", () => {
    expect(isSafePluginRelativePath("../secret.html")).toBe(false);
    expect(isSafePluginRelativePath("/abs/index.html")).toBe(false);
    expect(isSafePluginRelativePath("dist/index.html")).toBe(true);

    expect(
      parseUiPluginManifest({
        v: 1,
        id: "notion",
        version: "0.1.0",
        name: "Notion",
        description: "Pages",
        entry: "../escape.html",
        uses: ["state"],
      }).ok,
    ).toBe(false);

    expect(
      parseUiPluginManifest({
        v: 1,
        id: "notion",
        version: "latest",
        name: "Notion",
        description: "Pages",
        entry: "dist/index.html",
        uses: ["state"],
      }).ok,
    ).toBe(false);

    expect(
      parseUiPluginManifest({
        v: 1,
        id: "notion",
        version: "0.1.0",
        name: "Notion",
        description: "Pages",
        entry: "dist/index.html",
        uses: ["shell"],
      }).ok,
    ).toBe(false);
  });
});
