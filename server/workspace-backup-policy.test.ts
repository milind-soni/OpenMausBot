import { describe, expect, it } from "vitest";
import type { Stats } from "node:fs";
import { backupScopeExcluded, canOmitRuntimeLink, coreOnlyKeptDir, dataEngineSpillPath, ephemeralWorkspaceTokenPath, excludedSymlinkTargetPath, excludedVmHomeRuntimePath, excludedWalkPath, excludedWorkspaceAuthPath, legacyVmAppProfilePath, installedDependencyFolder, nestedCacheFolder, portableWorkspaceConfig, redownloadedOrgLibraryPath, restoredWorkspaceConfig } from "./workspace-backup-policy.ts";

describe("workspace backup data boundary", () => {
  it("keeps platform journals and their SQLite sidecars on the installation", () => {
    for (const name of ["platform-v1", "platform-v1/runs.db", "platform-v1/runs.db-wal"]) expect(excludedWorkspaceAuthPath(name)).toBe(true);
  });

  it("exports ordinary settings only and retains destination connection sections unchanged", () => {
    const connections = {
      xai: { key: "xai-secret", url: "https://source.example" },
      anthropic: { key: "claude-secret", url: "https://claude.example" },
      openaiCompat: { key: "api-secret", url: "https://api.example", model: "model", provider: "provider" },
      composio: { apiKey: "composio-secret", userId: "source-account", sessionId: "source-session" },
      box: { token: "boat-secret" }, opencodeGo: { apiKey: "go-secret" },
      tts: { key: "voice-secret", fishKey: "fish-secret", voice: "source-voice", provider: "fish" },
      imageGen: { key: "image-secret", customApiKey: "custom-secret", customUrl: "https://images.example/v1", provider: "custom" },
      instances: { source: { driver: "claudeAgent", environment: { ORDINARY_NAME: "env-secret" }, config: { unknown: "driver-secret" } } },
      mcpServers: { source: { command: "mcp", args: ["arg-secret"], env: { ORDINARY: "env-secret" }, headers: { Authorization: "Bearer header-secret" } } },
      futureConnection: { unrecognizedField: "future-secret" }, apiKey: "legacy-secret",
      defaultModelSelection: { instanceId: "source", model: "source" },
      signIn: { admins: ["source@example.com"] }, customDomain: "source.example", vps: { sshAlias: "source" },
      cliStartup: { access: "public-url", publicUrl: "https://source.example" },
    };
    const portable = portableWorkspaceConfig({ ...connections, language: "ja", features: { browser: true }, profile: { name: "Example" } });
    expect(portable).toEqual({ profile: { name: "Example" }, language: "ja", features: { browser: true } });
    const restored = restoredWorkspaceConfig(portable, { ...connections, language: "en", budgets: { monthlyUsd: 12 } });
    expect(restored).toEqual({ ...connections, ...portable });
    expect(restored.instances).toBe(connections.instances);
  });

  it("leaves the helper model with the destination: a restored backup never names one and never clears the destination's", () => {
    // it names one of this machine's provider instances, and switching it on sends bots' text to that provider
    const portable = portableWorkspaceConfig({ helper: { instanceId: "claude" }, language: "ja" });
    expect(portable).toEqual({ language: "ja" });
    expect(restoredWorkspaceConfig(portable, {})).not.toHaveProperty("helper");
    expect(restoredWorkspaceConfig(portable, { helper: { instanceId: "openrouter" } }).helper).toEqual({ instanceId: "openrouter" });
  });

  it("carries the follow-up title preference and keeps the destination's provider selection", () => {
    const source = { instanceId: "anthropic", model: "source-sonnet" };
    const destination = { instanceId: "anthropic", model: "destination-sonnet" };
    const portable = portableWorkspaceConfig({ threadTitles: { model: source, followUp: true } });
    expect(portable).toEqual({ threadTitles: { followUp: true } });
    expect(restoredWorkspaceConfig(portable, {}).threadTitles).toEqual({ followUp: true });
    expect(restoredWorkspaceConfig(portable, { threadTitles: { model: destination, followUp: false } }).threadTitles)
      .toEqual({ model: destination, followUp: true });
    expect(restoredWorkspaceConfig({}, { threadTitles: { followUp: true } })).not.toHaveProperty("threadTitles");
  });

  it("keeps the destination's own choice to let bots watch apps, and takes the backup's where there is none", () => {
    const off = portableWorkspaceConfig({ features: { browser: true, appWatch: "off" } });
    expect(restoredWorkspaceConfig(off, { features: { appWatch: "on" } }).features).toEqual({ browser: true, appWatch: "on" });
    expect(restoredWorkspaceConfig(off, {}).features).toEqual({ browser: true, appWatch: "off" });
    expect(restoredWorkspaceConfig({}, { features: { appWatch: "on" } }).features).toEqual({ appWatch: "on" });
  });

  it("keeps the destination's own computer-sharing switch, whatever the backup says", () => {
    const portable = portableWorkspaceConfig({ features: { browser: true, sharedComputers: true } });
    expect(restoredWorkspaceConfig(portable, { features: { sharedComputers: false } }).features).toEqual({ browser: true, sharedComputers: false });
    expect(restoredWorkspaceConfig(portable, {}).features).toEqual({ browser: true });
    expect(restoredWorkspaceConfig(portableWorkspaceConfig({ features: { sharedComputers: true } }), {})).not.toHaveProperty("features");
    expect(restoredWorkspaceConfig({}, { features: { sharedComputers: true, browser: true } }).features).toEqual({ sharedComputers: true });
  });

  it.each([
    "providers/account/.credentials.json", "providers/antigravity/profile/antigravity-acp/acp_token.json",
    "workspace-credentials.json", "browser-engine-key", "caddy/data/certificates/private.key",
    "external-runtimes.json", "external-runtimes.json.123.tmp",
    "command-allowlist.json", "command-allowlist.json.123.05a7b3e0-1234.tmp",
    "chrome-profile/Default/Cookies", ".agent-browser/auth/site.json",
    `vm-homes/${"a".repeat(64)}.folders.json`,
    `vm-homes/${"a".repeat(64)}.cleanup-pending`,
    `vm-homes/${"a".repeat(64)}.cleanup-committed`,
    `vm-homes/${"a".repeat(64)}.cleanup-pending.123.abc-def.tmp`,
    "vm-home/.browser-profiles/chrome/Cookies", "vm-homes/abc123/.browser-profiles/chromium/Local State",
    "vm-home/.app-profiles/app/session.dat", "vm-homes/abc123/.app-profiles/messenger/psk.key.",
    "config.json.123.tmp", "config.json.123.05a7b3e0-1234.tmp", "sessions.json.456.tmp",
    "webhooks.json.123.05a7b3e0-1234.tmp", "browser-engine-key.12.05a7b3e0-1234.tmp",
  ])("excludes known owned authentication path %s", (path) => {
    expect(excludedWorkspaceAuthPath(path)).toBe(true);
  });

  it("never exports or restores saved website logins or their key, the key sealing webhook secrets or the Grok Bot connector's key", () => {
    for (const path of ["logins.json.enc", "member-secrets.json.enc", "member-secrets.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "logins-key", "logins.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "logins-key.12.05a7b3e0-1234.tmp", "webhook-key", "webhook-key.12.05a7b3e0-1234.tmp",
      "grok-connector-key", "grok-connector-key.12.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["logins.json", "logins.md", "workspaces/bot/logins.json.enc", "attachments/logins-key"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores a mailbox's passwords or the key beside them", () => {
    for (const path of ["email.json.enc", "email-key", "email.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "email-key.12.05a7b3e0-1234.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["email.json", "email-keynotes", "workspaces/bot/email.json.enc", "attachments/email-key"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores external chat credentials or the key beside them", () => {
    for (const path of ["channels.json.enc", "channels-key", "channels.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "channels-key.12.05a7b3e0-1234.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["channels.json", "channels-keynotes", "workspaces/bot/channels.json.enc", "attachments/channels-key"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores iCloud Calendar or Telegram credentials and keys", () => {
    for (const path of ["telegram.json.enc", "telegram-key", "telegram-key.4242.05a7b3e0-1234.tmp", "icloud-calendar.json.enc", "icloud-calendar-key", "icloud-calendar.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "icloud-calendar-key.12.05a7b3e0-1234.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["icloud-calendar.json", "icloud-calendar-keynotes", "workspaces/bot/icloud-calendar.json.enc", "attachments/icloud-calendar-key"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports a GitHub sign-in's folder, whose config holds its token", () => {
    for (const path of ["github", "github/owner/config/hosts.yml", "github/p_abcdefghijklmnopqrstuv/config/hosts.yml", "github/owner/home/.gitconfig"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["workspaces/bot/github/notes.md", "githubber/x", "task-workspaces/b/t/github"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores a Cloud home's connected-apps installation", () => {
    for (const path of ["connected-apps-installation.json", "connected-apps-installation.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["connected-apps-installation.json.md", "workspaces/bot/connected-apps-installation.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores MCP sign-in tokens", () => {
    for (const path of ["mcp-oauth.json", "mcp-oauth.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["mcp-oauth.json.md", "workspaces/bot/mcp-oauth.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores the Bot API keys saved for teammates on other servers", () => {
    for (const path of ["remote-teammates.json", "remote-teammates.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["remote-teammates.json.md", "remote-teammate-work.json", "workspaces/bot/remote-teammates.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports the per-turn hook token directory, and only that directory", () => {
    for (const path of ["hook-tokens", "hook-tokens/0123456789abcdef01234567.token", "sessions.json.open"]) expect(ephemeralWorkspaceTokenPath(path)).toBe(true);
    for (const path of ["hook-tokens.md", "workspaces/bot/hook-tokens/notes.md", "attachments/api.token", "sessions.json.opened", "workspaces/bot/sessions.json.open"]) expect(ephemeralWorkspaceTokenPath(path)).toBe(false);
  });

  it("leaves out the temp file of a save wherever it is, and no other file that ends in .tmp", () => {
    for (const path of ["registry-history.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "workspaces/bot/MEMORY.md.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWalkPath(path)).toBe(true);
    for (const path of ["notes.tmp", "workspaces/bot/render.4242.tmp", "workspaces/bot/05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWalkPath(path)).toBe(false);
  });

  it("leaves out only the Organization library files Electron main downloads again", () => {
    for (const path of ["org-library/catalog.json", "org-library/catalog.json.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "org-library/blobs",
      `org-library/blobs/${"a".repeat(64)}.json`, `org-library/blobs/${"a".repeat(64)}.json.05a7b3e0-1234-4abc-8def-0123456789ab.tmp`]) {
      expect(redownloadedOrgLibraryPath(path)).toBe(true);
    }
    for (const path of ["org-library", "org-library/state.json", "org-library/presets.json", "org-library/catalog.json.bak", "org-library/blobs.md",
      "workspaces/bot/org-library/catalog.json", "attachments/org-library/blobs/x.json", "catalog.json", "blobs/x.json"]) {
      expect(redownloadedOrgLibraryPath(path)).toBe(false);
    }
  });

  it("leaves out a bot's DuckDB spill directory, and nothing else in its folder: its Data tables go", () => {
    for (const path of ["bots/b1/data-tmp", "bots/b1/data-tmp/duckdb_temp_storage-0.tmp"]) {
      expect(dataEngineSpillPath(path)).toBe(true);
    }
    for (const path of ["bots/b1/data.duckdb", "bots/b1/data.duckdb.wal", "bots/b1/SOUL.md", "bots/b1/sheet.json", "bots/b1/data.duckdb.bak", "bots/b1/data-tmp.zip", "bots/data.duckdb", "data.duckdb",
      "workspaces/bot/data.duckdb", "bots/b1/exports/data.duckdb", "attachments/data-tmp/x"]) {
      expect(dataEngineSpillPath(path)).toBe(false);
    }
  });

  it.each(["attachments/key.txt", "workspaces/bot/notes.md", "workspaces/bot/external-runtimes.json", "vm-home/project/config.json", "config.json", "webhooks.json"])("does not redact arbitrary user file %s", (path) => {
    expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("identifies local VM runtime artifacts, runtime link roots and core-only scope exclusions", () => {
    for (const path of [
      "vm-home/apps/demo/bin", "vm-homes/abc/apps/messenger/lib.so",
      "vm-home/.cache/mesa", "vm-homes/abc/.dbus/session-bus/id",
      "vm-homes/abc/.local/share/Trash/files/old.txt",
    ]) expect(excludedVmHomeRuntimePath(path)).toBe(true);
    for (const path of ["vm-homes/abc/notes/apps.md", "workspaces/bot/apps/tool", "vm-homes/abc/.local/bin/script"]) {
      expect(excludedVmHomeRuntimePath(path)).toBe(false);
    }

    for (const path of ["workspaces/bot/link", "vm-home/link", "vm-homes/abc/link"]) expect(canOmitRuntimeLink(path)).toBe(true);
    for (const path of ["attachments/link", "files/link", "bots.json"]) expect(canOmitRuntimeLink(path)).toBe(false);

    for (const path of ["task-workspaces", "task-workspaces/b/t/file.txt", "Task-Workspaces/b/file.txt", "vm-home/a", "vm-homes/abc/notes", "VM-Homes/notes.txt"]) {
      expect(backupScopeExcluded(path, true)).toBe(true);
      expect(backupScopeExcluded(path, false)).toBe(false);
    }
    for (const path of ["workspaces/bot/MEMORY.md", "bots.json", "skills-library/index.json"]) {
      expect(backupScopeExcluded(path, true)).toBe(false);
    }

    expect(legacyVmAppProfilePath("vm-home/.app-profiles/a")).toBe(true);
    expect(legacyVmAppProfilePath("vm-homes/bot/.app-profiles/a")).toBe(true);
    expect(legacyVmAppProfilePath("vm-home/.App-Profiles/a")).toBe(false);
    expect(legacyVmAppProfilePath("VM-Home/.app-profiles/a")).toBe(false);

    for (const name of ["task-workspaces", "vm-home", "vm-homes", "VM-Homes"]) expect(coreOnlyKeptDir(name)).toBe(true);
    for (const name of ["workspaces", "bots.json", "skills-library"]) expect(coreOnlyKeptDir(name)).toBe(false);

    for (const target of [
      "vm-homes/bot/.app-profiles/messenger/session.dat",
      "vm-homes/bot/.browser-profiles/chrome/Cookies",
      "vm-homes/bot/.App-Profiles/session.dat",
      "vm-homes/bot/apps/launcher",
      "vm-homes/bot/.cache/mesa",
      "vm-homes/bot/project/node_modules/pkg/index.js",
      "workspaces/bot/app/__pycache__/mod.pyc",
    ]) expect(excludedSymlinkTargetPath(target, false)).toBe(true);
    expect(excludedSymlinkTargetPath("vm-homes/bot/notes/readme.md", false)).toBe(false);
    expect(excludedSymlinkTargetPath("vm-homes/bot/notes/readme.md", true)).toBe(true);
  });

  it("skips nested .cache, .pnpm-store, and Linux VM runtime cache/trash directories without touching ordinary user folders", () => {
    const dirStat = { isDirectory: () => true, isSymbolicLink: () => false } as unknown as Stats;
    const fileStat = { isDirectory: () => false, isSymbolicLink: () => false } as unknown as Stats;
    expect(installedDependencyFolder("/tmp/nope", ".pnpm-store", dirStat)).toBe(true);
    expect(installedDependencyFolder("/tmp/nope", ".pnpm-store", fileStat)).toBe(false);
    expect(nestedCacheFolder("workspaces/bot/.cache", ".cache", dirStat)).toBe(true);
    expect(nestedCacheFolder("task-workspaces/bot/t1/app/.cache", ".cache", dirStat)).toBe(true);
    expect(nestedCacheFolder("vm-homes/vm1/.cache", ".cache", dirStat)).toBe(true);
    expect(nestedCacheFolder("vm-homes/vm1/.dbus", ".dbus", dirStat)).toBe(true);
    expect(nestedCacheFolder("vm-homes/vm1/.local/share/Trash", "Trash", dirStat)).toBe(true);
    expect(nestedCacheFolder("workspaces/bot/.cache", ".cache", fileStat)).toBe(false);
    expect(nestedCacheFolder("workspaces/bot/notes", "notes", dirStat)).toBe(false);
  });
});
