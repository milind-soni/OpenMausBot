import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { linkSignInFolder, SETTLED_MS, snapshotSignInHashes, syncSignIn } from "./sign-ins.ts";

let root = "", team = "", bob = "", owner = "";
const credentials = (token: string) => JSON.stringify({ claudeAiOauth: { accessToken: token } });
const write = (path: string, text: string, ageMs = 60_000) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
};
const files = () => ({ bob: { source: team, target: bob }, owner: { source: team, target: owner } });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-sign-ins-"));
  team = join(root, "server", ".claude", ".credentials.json");
  bob = join(root, "bob", ".claude", ".credentials.json");
  owner = join(root, "owner", ".claude", ".credentials.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the team's sign-in in an audience's home", () => {
  it("is copied in, private to the server's user, and left alone while nothing changed", () => {
    write(team, credentials("tok-1"));
    expect(syncSignIn(files().bob)).toBe("copied");
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-1"));
    if (process.platform !== "win32") expect(statSync(bob).mode & 0o077).toBe(0);
    expect(syncSignIn(files().bob)).toBe("same");
    // The team signs in again: every audience gets the new one.
    write(team, credentials("tok-2"), 1_000);
    expect(syncSignIn(files().bob)).toBe("copied");
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-2"));
  });

  it("a refresh an engine wrote in one audience becomes the team's, in place, and reaches the others", () => {
    write(team, credentials("tok-1"));
    syncSignIn(files().bob);
    syncSignIn(files().owner);
    const inode = statSync(team).ino;
    write(bob, credentials("tok-1+"), SETTLED_MS + 500);
    expect(syncSignIn(files().owner, [bob])).toBe("taken back");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-1+"));
    expect(statSync(team).ino).toBe(inode);
    expect(readFileSync(owner, "utf8")).toBe(credentials("tok-1+"));
    expect(syncSignIn(files().bob, [owner])).toBe("same");
  });

  it("a shorter refresh replaces the whole team's file, in place", () => {
    write(team, credentials("tok-1-long-access-token"));
    syncSignIn(files().bob);
    const inode = statSync(team).ino;
    write(bob, credentials("tok-2"), SETTLED_MS + 500);
    expect(syncSignIn(files().owner, [bob])).toBe("taken back");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-2"));
    expect(statSync(team).ino).toBe(inode);
    expect(readFileSync(owner, "utf8")).toBe(credentials("tok-2"));
  });

  it("a copy still being written, or one that does not read whole, is never taken back", () => {
    write(team, credentials("tok-1"));
    syncSignIn(files().bob);
    write(bob, credentials("tok-1+"), 0);
    expect(syncSignIn(files().bob)).toBe("same");
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-1+"));
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-1"));
    write(bob, '{"claudeAiOauth": {"accessTo', SETTLED_MS + 500);
    expect(syncSignIn(files().bob)).toBe("copied");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-1"));
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-1"));
  });

  it("goes when the team signs out, and a link or folder where the copy belongs is replaced by a copy", () => {
    write(team, credentials("tok-1"));
    syncSignIn(files().bob);
    rmSync(team);
    expect(syncSignIn(files().bob)).toBe("removed");
    expect(existsSync(bob)).toBe(false);
    write(team, credentials("tok-3"));
    if (process.platform !== "win32") {
      symlinkSync(join(root, "elsewhere"), bob);
      expect(syncSignIn(files().bob)).toBe("copied");
      expect(lstatSync(bob).isFile()).toBe(true);
    }
    rmSync(bob, { force: true });
    mkdirSync(bob, { recursive: true });
    expect(syncSignIn(files().bob)).toBe("copied");
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-3"));
  });
});

describe("the team's sign-in folder in an audience's home", () => {
  let teamFolder = "", bobFolder = "", ownerFolder = "";
  const folder = (target: string) => ({ source: teamFolder, target });
  const token = (access: string, refresh: string) => JSON.stringify({ access_token: access, refresh_token: refresh });
  /** What kimi-code 2.5.2 (FileTokenStorage.save) does with a refresh: a new file renamed over the old one. */
  const renameInto = (dir: string, text: string) => {
    writeFileSync(join(dir, ".kimi-code.json.tmp"), text);
    renameSync(join(dir, ".kimi-code.json.tmp"), join(dir, "kimi-code.json"));
  };
  beforeEach(() => {
    teamFolder = join(root, "server", ".kimi-code", "credentials");
    bobFolder = join(root, "bob", ".kimi-code", "credentials");
    ownerFolder = join(root, "owner", ".kimi-code", "credentials");
  });

  it("is the team's folder itself in every audience, so a refresh renamed in one is the one every other audience reads", () => {
    write(join(teamFolder, "kimi-code.json"), token("at-0", "rt-0"));
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    expect(linkSignInFolder(folder(ownerFolder))).toBe("linked");
    expect(linkSignInFolder(folder(bobFolder))).toBe("same");
    renameInto(bobFolder, token("at-1", "rt-1"));
    expect(readFileSync(join(teamFolder, "kimi-code.json"), "utf8")).toBe(token("at-1", "rt-1"));
    expect(readFileSync(join(ownerFolder, "kimi-code.json"), "utf8")).toBe(token("at-1", "rt-1"));
  });

  it("replaces a folder of copies from before, taking back a refresh made there but never a refused sign-in", () => {
    write(join(teamFolder, "kimi-code.json"), token("at-0", "rt-0"));
    write(join(teamFolder, "kimi-code-env-a.json"), token("at-0", "rt-0"));
    write(join(bobFolder, "kimi-code.json"), token("at-1", "rt-1"), SETTLED_MS + 500);
    write(join(bobFolder, "kimi-code-env-a.json"), token("", ""), SETTLED_MS + 500);
    write(join(bobFolder, "mcp", "server.json"), "{}", SETTLED_MS + 500);
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    expect(lstatSync(bobFolder).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(teamFolder, "kimi-code.json"), "utf8")).toBe(token("at-1", "rt-1"));
    expect(readFileSync(join(teamFolder, "kimi-code-env-a.json"), "utf8")).toBe(token("at-0", "rt-0"));
    expect(existsSync(join(teamFolder, "mcp"))).toBe(false);
  });

  it("puts a link that points elsewhere, or a file, back to the team's folder", () => {
    write(join(teamFolder, "kimi-code.json"), token("at-0", "rt-0"));
    write(join(root, "elsewhere", "kimi-code.json"), token("planted", "planted"));
    mkdirSync(dirname(bobFolder), { recursive: true });
    symlinkSync(join(root, "elsewhere"), bobFolder, process.platform === "win32" ? "junction" : "dir");
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    expect(readFileSync(join(bobFolder, "kimi-code.json"), "utf8")).toBe(token("at-0", "rt-0"));
    expect(readFileSync(join(root, "elsewhere", "kimi-code.json"), "utf8")).toBe(token("planted", "planted"));
    rmSync(bobFolder, { force: true });
    write(bobFolder, "not a folder");
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    expect(readFileSync(join(bobFolder, "kimi-code.json"), "utf8")).toBe(token("at-0", "rt-0"));
  });

  it("links nothing while the team has no folder of that engine, and drops a link left from before", () => {
    expect(linkSignInFolder(folder(bobFolder))).toBe("absent");
    expect(existsSync(bobFolder)).toBe(false);
    write(join(teamFolder, "kimi-code.json"), token("at-0", "rt-0"));
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    rmSync(dirname(teamFolder), { recursive: true, force: true });
    expect(linkSignInFolder(folder(bobFolder))).toBe("absent");
    expect(() => lstatSync(bobFolder)).toThrow();
  });

  it("makes the team's folder when the engine has signed in nowhere yet, so a first refresh lands there", () => {
    mkdirSync(dirname(teamFolder), { recursive: true });
    expect(linkSignInFolder(folder(bobFolder))).toBe("linked");
    expect(statSync(teamFolder).isDirectory()).toBe(true);
  });

  it("reconciles peer refreshes and clears copied noSymlink credential folders when the team folder disappears", () => {
    const fxTeam = join(root, "server", ".fx", "credentials");
    const fxAlice = join(root, "alice", ".fx", "credentials");
    const fxBob = join(root, "bob", ".fx", "credentials");
    write(join(fxTeam, "acct-1.json"), JSON.stringify({ revision: 1 }), 120_000);
    expect(linkSignInFolder({ source: fxTeam, target: fxAlice, noSymlink: true })).toBe("linked");
    expect(lstatSync(fxAlice).isDirectory()).toBe(true);
    expect(lstatSync(fxAlice).isSymbolicLink()).toBe(false);

    write(join(fxAlice, "acct-1.json"), JSON.stringify({ revision: 2 }), SETTLED_MS + 500);
    expect(linkSignInFolder({ source: fxTeam, target: fxBob, noSymlink: true }, Date.now(), [fxAlice])).toBe("linked");
    expect([fxAlice, fxTeam, fxBob].map((dir) => JSON.parse(readFileSync(join(dir, "acct-1.json"), "utf8")).revision)).toEqual([2, 2, 2]);

    rmSync(dirname(fxTeam), { recursive: true, force: true });
    expect(linkSignInFolder({ source: fxTeam, target: fxAlice, noSymlink: true })).toBe("absent");
    expect(linkSignInFolder({ source: fxTeam, target: fxBob, noSymlink: true })).toBe("absent");
    expect(existsSync(fxAlice)).toBe(false);
    expect(existsSync(fxBob)).toBe(false);
  });

  it("refuses symlinks planted inside or over a noSymlink credential folder so host files cannot be overwritten", () => {
    if (process.platform === "win32") return;
    const fxTeam = join(root, "server", ".fx", "credentials");
    const fxAlice = join(root, "alice", ".fx", "credentials");
    const fxBob = join(root, "bob", ".fx", "credentials");
    const outsideHost = join(root, "host-secret.json");
    write(outsideHost, JSON.stringify({ host: "untouched" }), 300_000);
    write(join(fxTeam, "x.json"), JSON.stringify({ revision: 1 }), 120_000);

    expect(linkSignInFolder({ source: fxTeam, target: fxAlice, noSymlink: true })).toBe("linked");
    write(join(fxAlice, "x.json"), JSON.stringify({ attacker: true }), SETTLED_MS + 500);
    rmSync(join(fxTeam, "x.json"));
    symlinkSync(outsideHost, join(fxTeam, "x.json"));

    expect(linkSignInFolder({ source: fxTeam, target: fxAlice, noSymlink: true })).toBe("same");
    expect(linkSignInFolder({ source: fxTeam, target: fxBob, noSymlink: true }, Date.now(), [fxAlice])).toBe("linked");
    expect(readFileSync(outsideHost, "utf8")).toBe(JSON.stringify({ host: "untouched" }));
    expect(existsSync(join(fxBob, "x.json"))).toBe(false);

    rmSync(fxTeam, { recursive: true, force: true });
    symlinkSync(join(root, "outside-dir"), fxTeam);
    expect(linkSignInFolder({ source: fxTeam, target: fxAlice, noSymlink: true })).toBe("refused");
  });

  it("takes back an unbound refresh immediately when settledMs is 0, while ignoring symlinks at the audience target", () => {
    write(team, credentials("tok-1"), 60_000);
    expect(syncSignIn(files().bob)).toBe("copied");
    write(bob, credentials("tok-fresh"), 0);
    expect(syncSignIn(files().bob, [], Date.now(), { settledMs: 0 })).toBe("taken back");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-fresh"));

    if (process.platform !== "win32") {
      const outside = join(root, "outside-cred.json");
      write(outside, credentials("tok-planted"), 0);
      rmSync(bob);
      symlinkSync(outside, bob);
      expect(syncSignIn(files().bob, [], Date.now(), { settledMs: 0 })).toBe("copied");
      expect(readFileSync(team, "utf8")).toBe(credentials("tok-fresh"));
      expect(lstatSync(bob).isFile()).toBe(true);
    }
  });

  it("takes back a same-millisecond refresh only when the team file still matches the spawn baseline", () => {
    const tiedAt = new Date(Date.now() - 5_000);
    write(team, credentials("tok-1"));
    utimesSync(team, tiedAt, tiedAt);
    expect(syncSignIn(files().bob)).toBe("copied");
    const baselineSha256 = snapshotSignInHashes([files().bob]).get(bob);
    expect(baselineSha256).toBeDefined();

    writeFileSync(bob, credentials("tok-refreshed"));
    utimesSync(bob, tiedAt, tiedAt);
    utimesSync(team, tiedAt, tiedAt);
    expect(syncSignIn(files().bob, [], tiedAt.getTime(), { settledMs: 0, baselineSha256 })).toBe("taken back");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-refreshed"));
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-refreshed"));

    const nextBaseline = snapshotSignInHashes([files().bob]).get(bob);
    writeFileSync(team, credentials("tok-team-concurrent"));
    utimesSync(team, tiedAt, tiedAt);
    utimesSync(bob, tiedAt, tiedAt);
    expect(syncSignIn(files().bob, [], tiedAt.getTime(), { settledMs: 0, baselineSha256: nextBaseline })).toBe("copied");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-team-concurrent"));
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-team-concurrent"));

    const validBaseline = snapshotSignInHashes([files().bob]).get(bob);
    for (const bad of ['{"claudeAiOauth":', JSON.stringify({ access_token: "", refresh_token: "" })]) {
      writeFileSync(bob, bad);
      utimesSync(bob, tiedAt, tiedAt);
      expect(syncSignIn(files().bob, [], tiedAt.getTime(), { settledMs: 0, baselineSha256: validBaseline })).toBe("copied");
      expect(readFileSync(team, "utf8")).toBe(credentials("tok-team-concurrent"));
      expect(readFileSync(bob, "utf8")).toBe(credentials("tok-team-concurrent"));
    }

    write(owner, credentials("tok-peer-same-ms"));
    utimesSync(owner, tiedAt, tiedAt);
    expect(syncSignIn(files().bob, [owner], tiedAt.getTime(), { settledMs: 0, baselineSha256: validBaseline })).toBe("same");
    expect(readFileSync(team, "utf8")).toBe(credentials("tok-team-concurrent"));
  });

  it("never writes through a planted predictable temp-file symlink when copying credentials", () => {
    if (process.platform === "win32") return;
    write(team, credentials("tok-safe"));
    const outsideVictim = join(root, "outside-victim.json");
    write(outsideVictim, "untouched");
    mkdirSync(dirname(bob), { recursive: true });
    const plantedTemp = join(dirname(bob), `.${basename(bob)}.${process.pid}.omb`);
    symlinkSync(outsideVictim, plantedTemp);

    expect(syncSignIn(files().bob)).toBe("copied");
    expect(readFileSync(bob, "utf8")).toBe(credentials("tok-safe"));
    expect(readFileSync(outsideVictim, "utf8")).toBe("untouched");
    expect(lstatSync(plantedTemp).isSymbolicLink()).toBe(true);
  });

  it("refuses audience ancestor symlinks under targetRoot (and at dirname(target)) before deleting, chmodding, mkdirring, or copying", () => {
    if (process.platform === "win32") return;
    const bobHome = join(root, "bob-home");
    const outside = join(root, "outside-aws");
    mkdirSync(bobHome, { recursive: true });
    write(join(outside, "credentials", "victim.json"), JSON.stringify({ keep: "victim-cred" }));
    write(join(outside, "auth.json"), JSON.stringify({ keep: "victim-auth" }));
    chmodSync(outside, 0o755);
    chmodSync(join(outside, "credentials"), 0o755);
    symlinkSync(outside, join(bobHome, ".fx"));

    const teamFxCreds = join(root, "server", ".fx", "credentials");
    const teamFxLogins = join(root, "server", ".fx", "logins");
    const teamFxAuth = join(root, "server", ".fx", "auth.json");
    const bobFxCreds = join(bobHome, ".fx", "credentials");
    const bobFxLogins = join(bobHome, ".fx", "logins");
    const bobFxAuth = join(bobHome, ".fx", "auth.json");

    expect(linkSignInFolder({ source: teamFxCreds, target: bobFxCreds, noSymlink: true }, Date.now(), [], { targetRoot: bobHome })).toBe("refused");
    expect(linkSignInFolder({ source: teamFxCreds, target: bobFxCreds, noSymlink: true })).toBe("refused");
    expect(syncSignIn({ source: teamFxAuth, target: bobFxAuth }, [], Date.now(), { targetRoot: bobHome })).toBe("same");
    expect(readFileSync(join(outside, "credentials", "victim.json"), "utf8")).toBe(JSON.stringify({ keep: "victim-cred" }));
    expect(readFileSync(join(outside, "auth.json"), "utf8")).toBe(JSON.stringify({ keep: "victim-auth" }));

    write(join(teamFxCreds, "acct.json"), JSON.stringify({ team: "acct" }));
    write(teamFxAuth, JSON.stringify({ team: "auth" }));
    expect(linkSignInFolder({ source: teamFxCreds, target: bobFxCreds, noSymlink: true }, Date.now(), [], { targetRoot: bobHome })).toBe("refused");
    expect(linkSignInFolder({ source: teamFxCreds, target: bobFxCreds, noSymlink: true })).toBe("refused");
    expect(linkSignInFolder({ source: teamFxLogins, target: bobFxLogins, noSymlink: true }, Date.now(), [], { targetRoot: bobHome })).toBe("refused");
    expect(syncSignIn({ source: teamFxAuth, target: bobFxAuth }, [], Date.now(), { targetRoot: bobHome })).toBe("same");
    expect(statSync(outside).mode & 0o777).toBe(0o755);
    expect(statSync(join(outside, "credentials")).mode & 0o777).toBe(0o755);
    expect(existsSync(join(outside, "logins"))).toBe(false);
    expect(existsSync(join(outside, "credentials", "acct.json"))).toBe(false);
    expect(readFileSync(join(outside, "credentials", "victim.json"), "utf8")).toBe(JSON.stringify({ keep: "victim-cred" }));
    expect(readFileSync(join(outside, "auth.json"), "utf8")).toBe(JSON.stringify({ keep: "victim-auth" }));

    const nestedOutside = join(root, "outside-nested");
    write(join(nestedOutside, "share", "opencode", "auth.json"), JSON.stringify({ keep: "nested" }));
    symlinkSync(nestedOutside, join(bobHome, ".local"));
    const teamOpencode = join(root, "server", ".local", "share", "opencode", "auth.json");
    const bobOpencode = join(bobHome, ".local", "share", "opencode", "auth.json");
    write(teamOpencode, JSON.stringify({ team: "opencode" }));
    expect(syncSignIn({ source: teamOpencode, target: bobOpencode }, [], Date.now(), { targetRoot: bobHome })).toBe("same");
    expect(readFileSync(join(nestedOutside, "share", "opencode", "auth.json"), "utf8")).toBe(JSON.stringify({ keep: "nested" }));
  });

  it("fans out a taken-back refresh atomically to existing stale peers without creating missing peers, following symlinks, or clobbering newer copies", () => {
    const teamFx = join(root, "server", ".fx", "chatgpt-auth.json");
    const bobHome = join(root, "bob-fan");
    const staleHome = join(root, "stale-fan");
    const missingHome = join(root, "missing-fan");
    const newerHome = join(root, "newer-fan");
    const symlinkHome = join(root, "symlink-fan");
    const dirSymlinkHome = join(root, "dir-symlink-fan");
    const bobFx = join(bobHome, ".fx", "chatgpt-auth.json");
    const staleFx = join(staleHome, ".fx", "chatgpt-auth.json");
    const missingFx = join(missingHome, ".fx", "chatgpt-auth.json");
    const newerFx = join(newerHome, ".fx", "chatgpt-auth.json");
    const symlinkFx = join(symlinkHome, ".fx", "chatgpt-auth.json");
    const dirSymlinkFx = join(dirSymlinkHome, ".fx", "chatgpt-auth.json");
    const victim = join(root, "fanout-victim.json");
    const outsideDir = join(root, "fanout-outside-dir");

    write(teamFx, JSON.stringify({ token: "token-1" }), 30_000);
    write(staleFx, JSON.stringify({ token: "token-1" }), 30_000);
    mkdirSync(missingHome, { recursive: true });
    write(newerFx, JSON.stringify({ token: "token-3-newer" }), 1_000);
    write(bobFx, JSON.stringify({ token: "token-2-refreshed" }), 10_000);
    const fanOut = [bobFx, staleFx, missingFx, newerFx];
    if (process.platform !== "win32") {
      write(victim, JSON.stringify({ keep: "victim" }), 30_000);
      mkdirSync(dirname(symlinkFx), { recursive: true });
      symlinkSync(victim, symlinkFx);
      write(join(outsideDir, "chatgpt-auth.json"), JSON.stringify({ keep: "outside-dir" }), 30_000);
      mkdirSync(dirSymlinkHome, { recursive: true });
      symlinkSync(outsideDir, join(dirSymlinkHome, ".fx"));
      fanOut.push(symlinkFx, dirSymlinkFx);
    }

    expect(syncSignIn({ source: teamFx, target: bobFx }, [], Date.now(), {
      settledMs: 0,
      targetRoot: bobHome,
      fanOut,
    })).toBe("taken back");

    expect(JSON.parse(readFileSync(teamFx, "utf8")).token).toBe("token-2-refreshed");
    expect(JSON.parse(readFileSync(bobFx, "utf8")).token).toBe("token-2-refreshed");
    expect(JSON.parse(readFileSync(staleFx, "utf8")).token).toBe("token-2-refreshed");
    expect(existsSync(missingFx)).toBe(false);
    expect(JSON.parse(readFileSync(newerFx, "utf8")).token).toBe("token-3-newer");
    if (process.platform !== "win32") {
      expect(lstatSync(symlinkFx).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe(JSON.stringify({ keep: "victim" }));
      expect(readFileSync(join(outsideDir, "chatgpt-auth.json"), "utf8")).toBe(JSON.stringify({ keep: "outside-dir" }));
    }
  });
});

describe("a copy of the team's sign-in", () => {
  it("that its engine marked refused is never taken back over the team's", () => {
    const refusedTeam = join(root, "server", ".kimi-code", "config", "kimi-code.json");
    const refusedCopy = join(root, "bob", ".kimi-code", "config", "kimi-code.json");
    write(refusedTeam, JSON.stringify({ access_token: "at-1", refresh_token: "rt-1" }));
    write(refusedCopy, JSON.stringify({ access_token: "", refresh_token: "" }), SETTLED_MS + 500);
    expect(syncSignIn({ source: refusedTeam, target: refusedCopy })).toBe("copied");
    expect(JSON.parse(readFileSync(refusedTeam, "utf8")).refresh_token).toBe("rt-1");
    expect(JSON.parse(readFileSync(refusedCopy, "utf8")).refresh_token).toBe("rt-1");
  });
});
