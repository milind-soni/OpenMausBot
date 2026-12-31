import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { edgeCertificateStorage } from "../cloud-home-start.ts";
import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { chatgptAccountHome } from "../drivers/codex-account-home.ts";
import { linkSharedCodexHome } from "../drivers/codex-shared-home.ts";
import { ENGINE_FOLDERS, audienceHome, homedSpawn } from "../engine-homes/layout.ts";
import { BoxRunner } from "./box.ts";
import { boxEnvironment } from "./env.ts";
import { bwrapArgs, planBox, visibleInBox, type BoxRequest, type BoxSetup } from "./plan.ts";
import { signInMasks } from "./sign-in-masks.ts";

// Under the checkout, like a Cloud's /data: the box keeps an engine folder under /tmp its own private one, so a fixture
// data folder there would never have its Codex homes put back.
const checkoutUnderTmp = ["/tmp", "/var/tmp", realpathSync(tmpdir())].some((base) => realpathSync(process.cwd()).startsWith(`${base}/`));
const root = realpathSync(mkdtempSync(join(process.cwd(), ".omb-test-sign-in-masks-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const put = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** A My Cloud volume as engines leave it: every engine signed in once, the edge's certificate, and what bots made in HOME. */
function volume(name: string) {
  const home = join(root, name), dataDir = join(home, ".openmausbot");
  const signIns = {
    claude: join(home, ".claude", ".credentials.json"),
    codex: join(home, ".codex", "auth.json"),
    codexConfig: join(home, ".codex", "config.toml"),
    grok: join(home, ".grok", "auth.json"),
    gemini: join(home, ".gemini", "oauth_creds.json"),
    fx: join(home, ".fx", "auth.json"),
    fxLogins: join(home, ".fx", "logins.json"),
    fxChatgpt: join(home, ".fx", "chatgpt-auth.json"),
    fxGrok: join(home, ".fx", "grok-auth.json"),
    fxGoogle: join(home, ".fx", "google-auth.json"),
    fxLoginEntry: join(home, ".fx", "logins", "user-team.json"),
    fxCredential: join(home, ".fx", "credentials", "acct-1.json"),
    fxKey: join(home, ".fx", "api-key"),
    fxGeminiKey: join(home, ".fx", "gemini-api-key"),
    opencode: join(home, ".local", "share", "opencode", "auth.json"),
    pi: join(home, ".pi", "agent", "auth.json"),
    muse: join(home, ".config", "muse", "auth.json"),
    copilot: join(home, ".copilot", "config.json"),
    droid: join(home, ".factory", "auth.v2.loginkeychain"),
    devin: join(home, ".local", "share", "devin", "credentials.toml"),
  };
  for (const file of Object.values(signIns)) put(file, `{"token":"${file}"}`);
  const edge = join(edgeCertificateStorage(home), "certificates", "site.key");
  const botFiles = [join(home, ".gitconfig"), join(home, ".ssh", "id_ed25519"), join(home, ".local", "bin", "tool"), join(home, ".claude", "skills", "mine", "SKILL.md")];
  for (const file of [edge, ...botFiles]) put(file);
  const cwd = join(dataDir, "task-workspaces", "bot-a", "thread-1");
  for (const folder of [cwd, join(dataDir, "workspaces", "bot-a")]) mkdirSync(folder, { recursive: true });
  put(join(dataDir, "messages.db"));
  const setup: BoxSetup = { dataDir, home, codeRoots: [], engineRoots: [], bridges: [] };
  const plan = (request: Omit<BoxRequest, "command" | "args" | "cwd"> & { cwd?: string }) => {
    const full: BoxRequest = { command: "engine", args: [], cwd, ...request };
    return planBox(setup, full, full.home ? undefined : signInMasks({ home, dataDir, env: full.env, engine: full.engine }));
  };
  return { home, dataDir, signIns, edge, botFiles, cwd, setup, plan };
}

describe.skipIf(checkoutUnderTmp)("a bot box on a My Cloud keeps only its own engine account's sign-in", () => {
  const cloud = volume("my-cloud");
  const { signIns, home, dataDir } = cloud;

  it("shares the Factory Keychain file only with Droid", () => {
    const factory = ENGINE_FOLDERS.find((folder) => folder.drivers.includes("droidAgent"));
    expect(factory?.shared).toContain(".factory/auth.v2.loginkeychain");
    const env = { HOME: home };
    const droidPlan = cloud.plan({ env, engine: "droidAgent" });
    expect(visibleInBox(droidPlan, signIns.droid)).toBe("rw");
    for (const other of [signIns.claude, signIns.codex, signIns.grok]) expect(visibleInBox(droidPlan, other), other).toBe("none");
    for (const engine of ["claudeAgent", "codex"]) expect(visibleInBox(cloud.plan({ env, engine }), signIns.droid), engine).toBe("none");
  });

  it("masks a custom FACTORY_HOME_OVERRIDE under HOME for every engine except Droid", () => {
    const custom = volume("custom-factory-cloud");
    const factoryHome = join(custom.home, "factory-work");
    const customKeychain = join(factoryHome, ".factory", "auth.v2.loginkeychain");
    const customSettings = join(factoryHome, ".factory", "settings.json");
    put(customKeychain, `{"token":"custom-droid"}`);
    put(customSettings, `{"model":"custom"}`);
    const env = { HOME: custom.home, FACTORY_HOME_OVERRIDE: factoryHome };
    const droidPlan = custom.plan({ env, engine: "droidAgent" });
    expect(visibleInBox(droidPlan, customKeychain)).toBe("rw");
    expect(visibleInBox(droidPlan, customSettings)).toBe("rw");
    expect(visibleInBox(droidPlan, custom.signIns.droid)).toBe("none");
    for (const other of [custom.signIns.claude, custom.signIns.codex, custom.signIns.grok]) {
      expect(visibleInBox(droidPlan, other), other).toBe("none");
    }
    for (const engine of ["claudeAgent", "codex", undefined]) {
      const plan = custom.plan({ env, engine });
      expect(visibleInBox(plan, customKeychain), String(engine)).toBe("none");
      expect(visibleInBox(plan, customSettings), String(engine)).toBe("none");
    }
    rmSync(join(custom.home, ".gemini"), { recursive: true });
    symlinkSync(join(factoryHome, ".factory"), join(custom.home, ".gemini"));
    const geminiPlan = custom.plan({ env, engine: "geminiAgent" });
    expect(visibleInBox(geminiPlan, customSettings)).toBe("none");
    expect(visibleInBox(geminiPlan, customKeychain)).toBe("none");
  });

  it("a Claude bot on the default account keeps its login and no other engine's, nor the data folder or the edge's keys", () => {
    const plan = cloud.plan({ env: { HOME: home }, engine: "claudeAgent" });
    expect(visibleInBox(plan, signIns.claude)).toBe("rw");
    for (const other of [signIns.codex, signIns.codexConfig, signIns.grok, signIns.gemini, signIns.opencode, signIns.pi]) expect(visibleInBox(plan, other), other).toBe("none");
    expect(visibleInBox(plan, join(dataDir, "messages.db"))).toBe("none");
    expect(visibleInBox(plan, cloud.edge)).toBe("none");
  });

  it("a Codex bot on the default account keeps that login through MausBot's own Codex home, and no other engine's", () => {
    const own = join(dataDir, "providers", "codex-own", "h1", "codex");
    expect(linkSharedCodexHome(join(home, ".codex"), own, "person")).toBe(true);
    const env = { HOME: home, CODEX_HOME: own };
    const plan = cloud.plan({ env, engine: "codex" });
    expect(visibleInBox(plan, join(own, "auth.json"))).toBe("rw");
    expect(visibleInBox(plan, signIns.codex), "the link's target, which the engine reads and refreshes").toBe("rw");
    expect(visibleInBox(plan, signIns.codexConfig)).toBe("rw");
    for (const other of [signIns.claude, signIns.grok, signIns.gemini]) expect(visibleInBox(plan, other), other).toBe("none");
  });

  it("a Codex bot on an added ChatGPT account keeps only that account's login, never the default account's", () => {
    const work = chatgptAccountHome("chatgpt-work", dataDir), spare = chatgptAccountHome("chatgpt-spare", dataDir);
    for (const account of [work, spare]) {
      linkSharedCodexHome(join(home, ".codex"), account, "own");
      put(join(account, "auth.json"), `{"account":"${account}"}`);
    }
    const env = boxEnvironment({ HOME: home, CODEX_HOME: work, OMB_DATA_DIR: dataDir });
    expect(env).toEqual({ HOME: home, CODEX_HOME: work });
    const plan = cloud.plan({ env, engine: "codex" });
    expect(visibleInBox(plan, join(work, "auth.json"))).toBe("rw");
    expect(visibleInBox(plan, signIns.codex), "the default account's login").toBe("none");
    expect(visibleInBox(plan, join(spare, "auth.json")), "another added account's login").toBe("none");
    expect(visibleInBox(plan, signIns.codexConfig), "the person's Codex setup, linked into the account's home").toBe("rw");
    expect(visibleInBox(plan, signIns.claude)).toBe("none");
  });

  it("only fx can use the saved fx login store and gateway key, and a custom FX_HOME hides the default store", () => {
    const fxTopLevel = [
      signIns.fx, signIns.fxLogins, signIns.fxChatgpt, signIns.fxGrok,
      signIns.fxGoogle, signIns.fxKey, signIns.fxGeminiKey,
    ];
    const allDefaultFx = [...fxTopLevel, signIns.fxLoginEntry, signIns.fxCredential];
    const fx = cloud.plan({ env: { HOME: home }, engine: "fxAgent" });
    const fxMasks = signInMasks({ home, dataDir, env: { HOME: home }, engine: "fxAgent" });
    const other = cloud.plan({ env: { HOME: home }, engine: "ompAgent" });
    for (const file of allDefaultFx) {
      expect(visibleInBox(fx, file), file).toBe("rw");
      expect(visibleInBox(other, file), file).toBe("none");
    }
    expect(fxMasks.hidden).not.toContain(join(home, ".fx"));
    expect(fxMasks.folders).toContain(join(home, ".fx"));
    expect(fx.mounts).toContainEqual({ kind: "bind", source: join(home, ".fx"), target: join(home, ".fx"), optional: true });
    for (const file of fxTopLevel) {
      expect(fxMasks.own, file).not.toContain(file);
      expect(fxMasks.ownUnbound, file).toContain(file);
      expect(fx.mounts.some((mount) => mount.kind === "bind" && mount.target === file), file).toBe(false);
    }
    for (const foreignEngine of ["claudeAgent", "ompAgent", undefined] as const) {
      const foreignMasks = signInMasks({ home, dataDir, env: { HOME: home }, ...(foreignEngine ? { engine: foreignEngine } : {}) });
      expect(foreignMasks.hidden, foreignEngine ?? "unnamed").toContain(join(home, ".fx"));
      expect(foreignMasks.hidden, foreignEngine ?? "unnamed").not.toContain(join(home, ".fx", "logins"));
      expect(foreignMasks.hidden, foreignEngine ?? "unnamed").not.toContain(join(home, ".fx", "credentials"));
      for (const file of fxTopLevel) expect(foreignMasks.masked, `${foreignEngine ?? "unnamed"} ${file}`).not.toContain(file);
      const foreignPlan = cloud.plan({ env: { HOME: home }, ...(foreignEngine ? { engine: foreignEngine } : {}) });
      expect(visibleInBox(foreignPlan, join(home, ".fx", ".auth.json.tmp")), foreignEngine ?? "unnamed").toBe("none");
      expect(visibleInBox(foreignPlan, join(home, ".fx", "future-token.json")), foreignEngine ?? "unnamed").toBe("none");
    }
    expect(visibleInBox(fx, signIns.gemini)).toBe("none");

    const customFxHome = join(home, ".fx-work");
    const customFiles = [
      join(customFxHome, "logins.json"),
      join(customFxHome, "logins", "work-team.json"),
      join(customFxHome, "credentials", "acct-work.json"),
      join(customFxHome, "api-key"),
    ];
    for (const file of customFiles) put(file, `{"token":"${file}"}`);
    const workMasks = signInMasks({ home, dataDir, env: { HOME: home, FX_HOME: customFxHome }, engine: "fxAgent" });
    expect(workMasks.hidden).toContain(join(home, ".fx"));
    expect(workMasks.hidden).not.toContain(customFxHome);
    for (const file of fxTopLevel) expect(workMasks.masked, `work fx ${file}`).not.toContain(file);
    const workPlan = cloud.plan({ env: { HOME: home, FX_HOME: customFxHome }, engine: "fxAgent" });
    for (const file of customFiles) expect(visibleInBox(workPlan, file), file).toBe("rw");
    for (const file of allDefaultFx) {
      expect(visibleInBox(workPlan, file), `default ${file}`).toBe("none");
    }
    for (const [label, engine] of [["ompAgent", "ompAgent"], ["claudeAgent", "claudeAgent"], ["unnamed", undefined]] as const) {
      const otherWorkPlan = cloud.plan({ env: { HOME: home, FX_HOME: customFxHome }, ...(engine ? { engine } : {}) });
      for (const file of customFiles) expect(visibleInBox(otherWorkPlan, file), `${label} custom ${file}`).toBe("none");
      for (const file of allDefaultFx) {
        expect(visibleInBox(otherWorkPlan, file), `${label} default ${file}`).toBe("none");
      }
    }

    const externalFxHome = join(root, "srv-fx-account");
    const externalFiles = [
      join(externalFxHome, "logins.json"),
      join(externalFxHome, "credentials", "acct-ext.json"),
    ];
    for (const file of externalFiles) put(file, `{"token":"${file}"}`);
    const externalPlan = cloud.plan({ env: { HOME: home, FX_HOME: externalFxHome }, engine: "fxAgent" });
    const otherExternalPlan = cloud.plan({ env: { HOME: home, FX_HOME: externalFxHome }, engine: "ompAgent" });
    const unnamedExternalPlan = cloud.plan({ env: { HOME: home, FX_HOME: externalFxHome } });
    for (const file of externalFiles) {
      expect(visibleInBox(externalPlan, file), file).toBe("rw");
      expect(visibleInBox(otherExternalPlan, file), `other ${file}`).toBe("none");
      expect(visibleInBox(unnamedExternalPlan, file), `unnamed ${file}`).toBe("none");
    }
    for (const file of [signIns.fx, signIns.fxLogins, signIns.fxLoginEntry, signIns.fxCredential, signIns.fxKey]) {
      expect(visibleInBox(externalPlan, file), `default ${file}`).toBe("none");
    }
    const configuredInData = cloud.plan({ env: { HOME: home, FX_HOME: join(dataDir, "fx-secret") }, engine: "fxAgent", configured: true });
    expect(visibleInBox(configuredInData, join(dataDir, "fx-secret", "logins.json"))).toBe("none");

    const runner = new BoxRunner({ bwrap: "/usr/bin/bwrap", bridge: { socat: null, bridgeScript: "/bridge.js", node: "/node" }, setup: cloud.setup, denyEnv: new Set() });
    const fxWrapped = runner.wrap({ command: "fx", args: ["acp"], cwd: cloud.cwd, env: { HOME: home, FX_HOME: customFxHome }, engine: "fxAgent", allowEnv: ["FX_HOME"] });
    const ompWrapped = runner.wrap({ command: "omp", args: ["acp"], cwd: cloud.cwd, env: { HOME: home, FX_HOME: customFxHome }, engine: "ompAgent" });
    const unnamedWrapped = runner.wrap({ command: "sh", args: [], cwd: cloud.cwd, env: { HOME: home, FX_HOME: customFxHome } });
    expect(fxWrapped.env.FX_HOME).toBe(customFxHome);
    expect(fxWrapped.unbrokered).toEqual([]);
    expect(ompWrapped.env.FX_HOME).toBeUndefined();
    expect(unnamedWrapped.env.FX_HOME).toBeUndefined();

    for (const configuredFxHome of [customFxHome, "~/.fx-work", "$HOME/.fx-work"]) {
      const configuredRunner = new BoxRunner({
        bwrap: "/usr/bin/bwrap", bridge: { socat: null, bridgeScript: "/bridge.js", node: "/node" }, setup: cloud.setup, denyEnv: new Set(),
        instanceEnvs: () => [{ HOME: home, FX_HOME: configuredFxHome }],
      });
      for (const engine of ["ompAgent", "claudeAgent", undefined] as const) {
        const foreign = configuredRunner.wrap({ command: "sh", args: [], cwd: cloud.cwd, env: { HOME: home }, ...(engine ? { engine } : {}) });
        for (const file of customFiles) expect(visibleInBox(foreign.plan, file), `${configuredFxHome} ${engine ?? "unnamed"} ${file}`).toBe("none");
      }
      const defaultFx = configuredRunner.wrap({ command: "fx", args: ["acp"], cwd: cloud.cwd, env: { HOME: home }, engine: "fxAgent" });
      for (const file of customFiles) expect(visibleInBox(defaultFx.plan, file), `default fx ${configuredFxHome} ${file}`).toBe("none");
      expect(visibleInBox(defaultFx.plan, signIns.fx)).toBe("rw");
    }
  });

  it("never lets a symlinked sign-in folder hide HOME or own auth, while still hiding relocated credential folders", () => {
    const planted = volume("symlink-folder-cloud");
    rmSync(join(planted.home, ".fx", "logins"), { recursive: true, force: true });
    symlinkSync(planted.home, join(planted.home, ".fx", "logins"));
    const masks = signInMasks({ home: planted.home, dataDir: planted.dataDir, env: { HOME: planted.home }, engine: "claudeAgent" });
    expect(masks.hidden).not.toContain(planted.home);
    const plan = planted.plan({ env: { HOME: planted.home }, engine: "claudeAgent" });
    expect(visibleInBox(plan, planted.signIns.claude)).toBe("rw");
    expect(visibleInBox(plan, planted.cwd)).toBe("rw");
    for (const file of planted.botFiles) expect(visibleInBox(plan, file), file).toBe("rw");
    for (const other of [planted.signIns.codex, planted.signIns.grok, planted.signIns.fx, planted.signIns.fxCredential]) {
      expect(visibleInBox(plan, other), other).toBe("none");
    }

    rmSync(join(planted.home, ".fx", "logins"), { force: true });
    symlinkSync(join(planted.home, ".claude"), join(planted.home, ".fx", "logins"));
    const claudePlan = planted.plan({ env: { HOME: planted.home }, engine: "claudeAgent" });
    expect(visibleInBox(claudePlan, planted.signIns.claude)).toBe("rw");

    rmSync(join(planted.home, ".fx", "logins"), { recursive: true, force: true });
    rmSync(join(planted.home, ".fx", "credentials"), { recursive: true, force: true });
    const otherFxHome = join(planted.home, ".fx-other");
    mkdirSync(otherFxHome, { recursive: true });
    symlinkSync(join(planted.home, ".fx"), join(otherFxHome, "logins"));
    const fxMasks = signInMasks({
      home: planted.home, dataDir: planted.dataDir, env: { HOME: planted.home }, engine: "fxAgent",
      instanceEnvs: [{ FX_HOME: otherFxHome }],
    });
    expect(fxMasks.hidden).not.toContain(join(planted.home, ".fx"));
    const fxDirectPlan = planBox(
      planted.setup,
      { command: "fx", args: ["acp"], cwd: planted.cwd, env: { HOME: planted.home }, engine: "fxAgent" },
      { folders: [], own: [], ownUnbound: [planted.signIns.fx], masked: [], hidden: [join(planted.home, ".fx")] },
    );
    expect(visibleInBox(fxDirectPlan, planted.signIns.fx)).toBe("rw");
    expect(visibleInBox(claudePlan, planted.signIns.codex)).toBe("none");

    const relocated = join(planted.home, ".real-fx-logins");
    put(join(relocated, "acct.json"), '{"token":"relocated"}');
    rmSync(join(planted.home, ".fx", "logins"), { force: true });
    symlinkSync(relocated, join(planted.home, ".fx", "logins"));
    const foreignMasks = signInMasks({ home: planted.home, dataDir: planted.dataDir, env: { HOME: planted.home }, engine: "ompAgent" });
    expect(foreignMasks.hidden).toContain(join(planted.home, ".fx"));
    expect(foreignMasks.hidden).toContain(relocated);
    const foreignPlan = planted.plan({ env: { HOME: planted.home }, engine: "ompAgent" });
    expect(visibleInBox(foreignPlan, join(relocated, "acct.json"))).toBe("none");

    const fallback = volume("fx-unsafe-ancestor");
    put(join(fallback.home, ".claude", "auth.json"), '{"token":"fx-under-claude"}');
    rmSync(join(fallback.home, ".fx"), { recursive: true, force: true });
    symlinkSync(join(fallback.home, ".claude"), join(fallback.home, ".fx"));
    const fallbackMasks = signInMasks({ home: fallback.home, dataDir: fallback.dataDir, env: { HOME: fallback.home }, engine: "claudeAgent" });
    expect(fallbackMasks.hidden).not.toContain(join(fallback.home, ".claude"));
    expect(fallbackMasks.masked).toContain(join(fallback.home, ".claude", "auth.json"));
    const fallbackPlan = fallback.plan({ env: { HOME: fallback.home }, engine: "claudeAgent" });
    expect(visibleInBox(fallbackPlan, fallback.signIns.claude)).toBe("rw");
    expect(visibleInBox(fallbackPlan, join(fallback.home, ".claude", "auth.json"))).toBe("none");
  });

  it("a Copilot bot keeps the login `copilot login` left on this server, and no other engine's bot reads it", () => {
    const plan = cloud.plan({ env: { HOME: home }, engine: "copilotAgent" });
    expect(visibleInBox(plan, signIns.copilot)).toBe("rw");
    for (const other of [signIns.claude, signIns.codex, signIns.grok]) expect(visibleInBox(plan, other), other).toBe("none");
    for (const engine of ["claudeAgent", "codex"]) expect(visibleInBox(cloud.plan({ env: { HOME: home }, engine }), signIns.copilot), engine).toBe("none");
  });

  it("a Devin bot keeps the login `devin auth login` left on this server, and not OpenCode's beside it", () => {
    const plan = cloud.plan({ env: { HOME: home }, engine: "devinAgent" });
    expect(visibleInBox(plan, signIns.devin)).toBe("rw");
    for (const other of [signIns.opencode, signIns.claude, signIns.codex]) expect(visibleInBox(plan, other), other).toBe("none");
    for (const engine of ["claudeAgent", "opencodeGo"]) expect(visibleInBox(cloud.plan({ env: { HOME: home }, engine }), signIns.devin), engine).toBe("none");
  });

  it("a process of no signed-in engine (a shell step, an MCP server) keeps no sign-in at all", () => {
    for (const plan of [cloud.plan({ env: { HOME: home } }), cloud.plan({ env: { HOME: home }, engine: "customAcp" })]) {
      for (const file of Object.values(signIns)) expect(visibleInBox(plan, file), file).toBe("none");
    }
  });

  it("follows a link only to the same engine's file in HOME, never to another engine's sign-in a bot planted", () => {
    const planted = volume("planted-cloud");
    rmSync(planted.signIns.pi);
    symlinkSync(planted.signIns.codex, planted.signIns.pi);
    const own = join(planted.dataDir, "providers", "codex-own", "h2", "codex");
    mkdirSync(own, { recursive: true });
    symlinkSync(planted.signIns.claude, join(own, "auth.json"));
    const pi = planted.plan({ env: { HOME: planted.home }, engine: "piAgent" });
    expect(visibleInBox(pi, planted.signIns.codex)).toBe("none");
    const codex = planted.plan({ env: { HOME: planted.home, CODEX_HOME: own }, engine: "codex" });
    expect(visibleInBox(codex, planted.signIns.claude)).toBe("none");
    const customFx = join(planted.home, ".fx-planted");
    put(join(customFx, "auth.json"), '{"token":"fx-custom"}');
    rmSync(join(planted.home, ".pi", "agent"), { recursive: true });
    symlinkSync(customFx, join(planted.home, ".pi", "agent"));
    const piToCustomFx = planted.plan({ env: { HOME: planted.home, FX_HOME: customFx }, engine: "piAgent" });
    expect(visibleInBox(piToCustomFx, join(customFx, "auth.json"))).toBe("none");
  });

  it("keeps an engine's own login reached through a linked folder, and masks under HOME as the box has it when HOME is a link", () => {
    const linked = volume("linked-cloud");
    const real = join(linked.home, "dotfiles", "config");
    mkdirSync(dirname(real), { recursive: true });
    renameSync(join(linked.home, ".config"), real);
    symlinkSync(real, join(linked.home, ".config"));
    const muse = linked.plan({ env: { HOME: linked.home }, engine: "museCode" });
    expect(visibleInBox(muse, join(real, "muse", "auth.json"))).toBe("rw");
    expect(visibleInBox(linked.plan({ env: { HOME: linked.home }, engine: "claudeAgent" }), join(real, "muse", "auth.json"))).toBe("none");

    for (const configuredXdg of ["~/dotfiles/config", real]) {
      const configuredEnv = { HOME: linked.home, XDG_CONFIG_HOME: configuredXdg };
      const museWithEnv = planBox(
        linked.setup,
        { command: "muse", args: [], cwd: linked.cwd, env: configuredEnv, engine: "museCode" },
        signInMasks({
          home: linked.home, dataDir: linked.dataDir, env: configuredEnv, engine: "museCode",
          instanceEnvs: [{ XDG_CONFIG_HOME: configuredXdg }],
        }),
      );
      expect(visibleInBox(museWithEnv, join(real, "muse", "auth.json")), configuredXdg).toBe("rw");
      const defaultMuseWithEnv = planBox(
        linked.setup,
        { command: "muse", args: [], cwd: linked.cwd, env: { HOME: linked.home }, engine: "museCode" },
        signInMasks({
          home: linked.home, dataDir: linked.dataDir, env: { HOME: linked.home }, engine: "museCode",
          instanceEnvs: [{ XDG_CONFIG_HOME: configuredXdg }],
        }),
      );
      expect(visibleInBox(defaultMuseWithEnv, join(real, "muse", "auth.json")), `default ${configuredXdg}`).toBe("none");
      const claudeWithEnv = planBox(
        linked.setup,
        { command: "claude", args: [], cwd: linked.cwd, env: { HOME: linked.home }, engine: "claudeAgent" },
        signInMasks({
          home: linked.home, dataDir: linked.dataDir, env: { HOME: linked.home }, engine: "claudeAgent",
          instanceEnvs: [{ XDG_CONFIG_HOME: configuredXdg }],
        }),
      );
      expect(visibleInBox(claudeWithEnv, join(real, "muse", "auth.json")), configuredXdg).toBe("none");
    }

    const hijack = volume("hijack-xdg-cloud");
    rmSync(join(hijack.home, ".config"), { recursive: true, force: true });
    const workMuseAuth = join(hijack.home, ".config-work", "muse", "auth.json");
    put(workMuseAuth, '{"token":"work-muse"}');
    symlinkSync(join(hijack.home, ".config-work"), join(hijack.home, ".config"));
    const defaultHijackMuse = planBox(
      hijack.setup,
      { command: "muse", args: [], cwd: hijack.cwd, env: { HOME: hijack.home }, engine: "museCode" },
      signInMasks({
        home: hijack.home, dataDir: hijack.dataDir, env: { HOME: hijack.home }, engine: "museCode",
        instanceEnvs: [{ XDG_CONFIG_HOME: "~/.config-work" }],
      }),
    );
    expect(visibleInBox(defaultHijackMuse, workMuseAuth)).toBe("none");
    const workHijackEnv = { HOME: hijack.home, XDG_CONFIG_HOME: "~/.config-work" };
    const workHijackMuse = planBox(
      hijack.setup,
      { command: "muse", args: [], cwd: hijack.cwd, env: workHijackEnv, engine: "museCode" },
      signInMasks({
        home: hijack.home, dataDir: hijack.dataDir, env: workHijackEnv, engine: "museCode",
        instanceEnvs: [{ XDG_CONFIG_HOME: "~/.config-work" }],
      }),
    );
    expect(visibleInBox(workHijackMuse, workMuseAuth)).toBe("rw");

    const separate = volume("separate-xdg-cloud");
    put(join(separate.home, ".config-work", "muse", "auth.json"), '{"token":"work-muse"}');
    rmSync(join(separate.home, ".config", "muse"), { recursive: true, force: true });
    symlinkSync(join(separate.home, ".config-work", "muse"), join(separate.home, ".config", "muse"));
    const crossAccountMuse = planBox(
      separate.setup,
      { command: "muse", args: [], cwd: separate.cwd, env: { HOME: separate.home }, engine: "museCode" },
      signInMasks({
        home: separate.home, dataDir: separate.dataDir, env: { HOME: separate.home }, engine: "museCode",
        instanceEnvs: [{ XDG_CONFIG_HOME: "~/.config-work" }],
      }),
    );
    expect(visibleInBox(crossAccountMuse, join(separate.home, ".config-work", "muse", "auth.json"))).toBe("none");

    const alias = join(root, "home-link");
    symlinkSync(cloud.home, alias);
    const masks = signInMasks({ home: alias, dataDir: join(alias, ".openmausbot"), env: { HOME: alias }, engine: "claudeAgent" });
    expect(masks.masked).toContain(join(alias, ".codex", "auth.json"));
    expect(masks.hidden).toEqual([join(alias, ".omb-edge"), join(alias, ".fx")]);
    const plan = planBox({ ...cloud.setup, home: alias, dataDir: join(alias, ".openmausbot") }, { command: "claude", args: [], env: { HOME: alias }, engine: "claudeAgent" }, masks);
    expect(visibleInBox(plan, join(alias, ".codex", "auth.json"))).toBe("none");
    expect(visibleInBox(plan, join(alias, ".omb-edge", "caddy", "certificates", "site.key"))).toBe("none");
    expect(visibleInBox(plan, join(alias, ".claude", ".credentials.json"))).toBe("rw");
  });

  it("makes every folder between HOME and a sign-in a mount point, before the data folder's line, so none can be renamed away", () => {
    const plan = cloud.plan({ env: { HOME: home }, engine: "claudeAgent" });
    const binds = plan.mounts.flatMap((mount, index) => (mount.kind === "bind" && mount.source === mount.target ? [[mount.target, index] as const] : []));
    const at = new Map(binds);
    for (const folder of [".claude", ".codex", ".local", ".local/share", ".local/share/opencode", ".config", ".config/muse", ".pi", ".pi/agent"]) expect(at.has(join(home, folder)), folder).toBe(true);
    expect(at.get(join(home, ".local"))!).toBeLessThan(at.get(join(home, ".local", "share"))!);
    const dataLine = plan.mounts.findIndex((mount) => mount.kind === "tmpfs" && mount.target === dataDir);
    expect(at.get(join(home, ".claude"))!).toBeLessThan(dataLine);
    expect(visibleInBox(plan, join(home, ".local", "share", "other-tool", "state"))).toBe("rw");
  });

  it("a Muse bot keeps its login in HOME even where the spawn names another config folder, as its sign-in check does", () => {
    const plan = cloud.plan({ env: { HOME: home, XDG_CONFIG_HOME: join(root, "elsewhere") }, engine: "museCode" });
    expect(visibleInBox(plan, signIns.muse)).toBe("rw");
    expect(visibleInBox(plan, signIns.claude)).toBe("none");
  });

  it("masks stay last, so a path a driver puts back read-write never shows another engine's sign-in", () => {
    const plan = cloud.plan({ env: { HOME: home, CODEX_HOME: join(home, ".codex") }, engine: "claudeAgent", rw: [join(home, ".codex")], ro: [signIns.grok] });
    expect(visibleInBox(plan, signIns.codex)).toBe("none");
    expect(visibleInBox(plan, signIns.grok)).toBe("none");
  });

  it("still tmpfs-hides foreign credential and server-only folders when cwd is inside them", () => {
    for (const engine of ["claudeAgent", "ompAgent", undefined] as const) {
      const fxLoginsPlan = cloud.plan({ env: { HOME: home }, cwd: join(home, ".fx", "logins"), ...(engine ? { engine } : {}) });
      expect(visibleInBox(fxLoginsPlan, signIns.fxLoginEntry), `${engine ?? "unnamed"} logins`).toBe("none");
      const fxCredsPlan = cloud.plan({ env: { HOME: home }, cwd: join(home, ".fx", "credentials"), ...(engine ? { engine } : {}) });
      expect(visibleInBox(fxCredsPlan, signIns.fxCredential), `${engine ?? "unnamed"} credentials`).toBe("none");
      const edgePlan = cloud.plan({ env: { HOME: home }, cwd: join(home, ".omb-edge"), ...(engine ? { engine } : {}) });
      expect(visibleInBox(edgePlan, cloud.edge), `${engine ?? "unnamed"} edge`).toBe("none");
      const edgeNestedPlan = cloud.plan({ env: { HOME: home }, cwd: dirname(cloud.edge), ...(engine ? { engine } : {}) });
      expect(visibleInBox(edgeNestedPlan, cloud.edge), `${engine ?? "unnamed"} edge nested`).toBe("none");
    }
  });

  it("keeps what bots made in HOME and their own folders where they were", () => {
    const plan = cloud.plan({ env: { HOME: home }, engine: "claudeAgent" });
    for (const file of cloud.botFiles) expect(visibleInBox(plan, file), file).toBe("rw");
    expect(visibleInBox(plan, cloud.cwd)).toBe("rw");
    expect(visibleInBox(plan, join(dataDir, "workspaces", "bot-a", "MEMORY.md"))).toBe("rw");
  });

  it("masks only files that are there, so the box never makes an empty sign-in on the server's disk", () => {
    const bare = volume("bare-cloud");
    rmSync(join(bare.home, ".grok"), { recursive: true });
    rmSync(join(bare.home, ".omb-edge"), { recursive: true });
    const args = bwrapArgs(bare.plan({ env: { HOME: bare.home }, engine: "claudeAgent" }));
    expect(args.join(" ")).not.toContain(join(bare.home, ".grok"));
    expect(args.join(" ")).not.toContain(join(bare.home, ".omb-edge"));
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${bare.signIns.codex}`);
    expect(existsSync(join(bare.home, ".grok"))).toBe(false);
  });

  it("the box runner masks for a spawn in the server's HOME and leaves a Team Cloud audience's home as it plans it", () => {
    const runner = new BoxRunner({ bwrap: "/usr/bin/bwrap", bridge: { socat: null, bridgeScript: "/bridge.js", node: "/node" }, setup: cloud.setup, denyEnv: new Set() });
    const mine = runner.wrap({ command: "claude", args: [], cwd: cloud.cwd, env: { HOME: home }, engine: "claudeAgent" });
    expect(visibleInBox(mine.plan, signIns.codex)).toBe("none");
    expect(visibleInBox(mine.plan, signIns.claude)).toBe("rw");

    const audience = audienceHome(dataDir, "team");
    const homed = homedSpawn({ HOME: home }, { dataDir, serverHome: home, home: audience });
    const team: BoxRequest = { command: "claude", args: [], cwd: cloud.cwd, env: homed.env, home: homed.home, shared: homed.shared };
    const teamPlan = runner.wrap({ ...team, engine: "claudeAgent" }).plan;
    expect(teamPlan).toEqual(planBox(cloud.setup, team));
    expect(teamPlan.mounts.some((mount) => mount.kind === "mask")).toBe(false);
  });

  it("names every engine by a driver that exists, and the edge's certificate folder as the server's alone", () => {
    const kinds = new Set(BUILT_IN_DRIVERS.map((driver) => driver.driverKind));
    for (const folder of ENGINE_FOLDERS) for (const kind of folder.drivers) expect(kinds.has(kind), kind).toBe(true);
    expect(signInMasks({ home, dataDir, env: { HOME: home } }).hidden).toEqual([
      join(home, ".omb-edge"), join(home, ".fx"),
    ]);
    expect(readdirSync(home)).toContain(".omb-edge");
  });

  it("every boxed spawn of an engine that signs in in HOME names its engine, or its bots would lose their login", () => {
    const files = ["claude.ts", "claude-keepwarm.ts", "claude-sdk.ts", "codex.ts", "pi.ts", "pi-launch.ts", "pi-models.ts", "muse-code.ts", "acp/core.ts", "acp/session-pool.ts", "acp/browser-auth.ts", "acp/opencode-probe.ts", "acp/opencode-go.ts", "acp/deepseek.ts", "acp/fx.ts"];
    let checked = 0;
    for (const file of files) {
      const source = readFileSync(join(import.meta.dirname, "..", "drivers", file), "utf8");
      // Claude's processes start through the SDK's spawn hook, claudeSpawner, with the box options its caller gives.
      for (const match of source.matchAll(/\b(?:spawnCli|execCliBoxed|claudeSpawner)\(/g)) {
        let depth = 0, end = match.index;
        for (; end < source.length; end++) {
          if (source[end] === "(") depth++;
          else if (source[end] === ")" && --depth === 0) break;
        }
        const call = source.slice(match.index, end);
        if (!/"bot"|\bowner\)|box:/.test(call)) continue;
        checked++;
        expect(call, `${file}: ${call.slice(0, 80)}`).toMatch(/\bengine[:,]/);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(12);
    expect(readFileSync(join(import.meta.dirname, "..", "drivers", "claude-keepwarm.ts"), "utf8")).toMatch(/box: \{ ro: \[dir\b.*\], engine: "claudeAgent" \}/);
  });
});
