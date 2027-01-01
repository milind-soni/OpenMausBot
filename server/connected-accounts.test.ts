import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CONNECTED_ACCOUNTS_FILE, createConnectedAccounts, type AccountsRead } from "./connected-accounts.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Listed = { id: string; status: string; alias?: string };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "omb-accounts-"));
  dirs.push(dir);
  const file = join(dir, CONNECTED_ACCOUNTS_FILE);
  const clock = { at: Date.parse("2027-01-01T10:00:00Z") };
  const open = () => createConnectedAccounts(file, () => clock.at);
  const read = (apps: Record<string, Listed[]>, more: Partial<AccountsRead> = {}): AccountsRead =>
    ({ owner: "me", services: Object.fromEntries(Object.entries(apps).map(([app, accounts]) => [app, { accounts }])), complete: true, all: true, ...more });
  return { file, clock, open, read, accounts: open() };
}
const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map((row) => row.id);
const active = (id: string, alias?: string): Listed => ({ id, status: "ACTIVE", ...(alias ? { alias } : {}) });
const expired = (id: string, alias?: string): Listed => ({ id, status: "EXPIRED", ...(alias ? { alias } : {}) });

describe("an account that is signed out", () => {
  it.each(["EXPIRED", "REVOKED", "INACTIVE", "FAILED"])("is noticed once: %s", (status) => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    expect(ids(accounts.saw(read({ gmail: [{ id: "ca_1", status }] })).signedOut)).toEqual(["ca_1"]);
    expect(accounts.saw(read({ gmail: [{ id: "ca_1", status }] })).signedOut).toEqual([]);
    expect(accounts.toTell()).toEqual([expect.objectContaining({ id: "ca_1", app: "gmail" })]);
  });

  it("is never concluded from an account that is missing, from one that is being connected, or from a status with another name", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1")], github: [active("ca_2")], linear: [active("ca_3")] }));
    expect(accounts.saw(read({ github: [{ id: "ca_2", status: "INITIATED" }], linear: [{ id: "ca_3", status: "RESTING" }] })).signedOut).toEqual([]);
    expect(accounts.saw(read({}, { complete: false })).signedOut).toEqual([]);
    expect(accounts.toTell()).toEqual([]);
  });

  it("is known from before this record began", () => {
    const { accounts, read } = setup();
    expect(ids(accounts.saw(read({ github: [expired("ca_old")], gmail: [active("ca_1")] })).signedOut)).toEqual(["ca_old"]);
    expect(ids(accounts.toTell())).toEqual(["ca_old"]);
  });

  it("is not said to have worked when this record never saw it work", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ github: [expired("ca_old")], gmail: [active("ca_1")] }));
    accounts.saw(read({ github: [expired("ca_old")], gmail: [expired("ca_1")] }));
    expect(ids(accounts.signedOut())).toEqual(["ca_old", "ca_1"]);
    expect([accounts.account("ca_old")!.worked, accounts.account("ca_1")!.worked]).toEqual([undefined, true]);
  });

  it("is not a sign-in that nobody finished", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({ gmail: [active("ca_1"), { id: "ca_2", status: "INITIATED" }] }));
    expect(accounts.saw(read({ gmail: [active("ca_1"), expired("ca_2")] })).signedOut).toEqual([]);
    expect(accounts.toTell()).toEqual([]);
  });

  it("is told once, and again only when it was signed out again a day later", () => {
    const { accounts, read, clock } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    accounts.told(["ca_1"]);
    expect(accounts.toTell()).toEqual([]);
    clock.at += 3 * DAY;
    expect(accounts.toTell()).toEqual([]);

    expect(ids(accounts.saw(read({ gmail: [active("ca_1")] })).works)).toEqual(["ca_1"]);
    clock.at += MINUTE;
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    expect(ids(accounts.toTell())).toEqual(["ca_1"]);

    accounts.told(["ca_1"]);
    accounts.saw(read({ gmail: [active("ca_1")] }));
    clock.at += HOUR;
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    expect(accounts.toTell()).toEqual([]);
    clock.at += DAY;
    expect(ids(accounts.toTell())).toEqual(["ca_1"]);
  });

  it("is not told once the person removed it", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    accounts.saw(read({}));
    expect(accounts.toTell()).toEqual([]);
  });

  it("is remembered over a restart, in a file only this user can read", () => {
    const { accounts, read, open, file } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    accounts.told(["ca_1"]);
    const again = open();
    expect(again.saw(read({ gmail: [expired("ca_1")] })).signedOut).toEqual([]);
    expect(again.toTell()).toEqual([]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("starts over with the accounts of another owner, and with a file that cannot be read", () => {
    const { accounts, read, open, file } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    expect(accounts.saw(read({ gmail: [active("ca_9")] }, { owner: "someone else" }))).toEqual({ signedOut: [], works: [] });
    expect(accounts.successions()).toEqual([]);
    expect(accounts.account("ca_1")).toBeUndefined();
    writeFileSync(file, "{ not json");
    expect(open().signedOut()).toEqual([]);
  });

  it("is forgotten when the accounts of another owner can't be read whole", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({ gmail: [expired("ca_1")] }));
    accounts.saw(read({ gmail: [active("ca_9")] }, { owner: "someone else", complete: false }));
    expect(accounts.signedOut()).toEqual([]);
  });

  it("stays told however often it is read, and is still there when a list came up short", () => {
    const { accounts, read, clock } = setup();
    accounts.saw(read({ gmail: [active("ca_1"), active("ca_2", "Work")] }));
    accounts.saw(read({ gmail: [expired("ca_1"), active("ca_2", "Work")] }));
    accounts.told(["ca_1"]);
    clock.at += 3 * DAY;
    accounts.saw(read({ gmail: [expired("ca_1"), active("ca_2", "Work")] }));
    expect(accounts.toTell()).toEqual([]);
    accounts.saw(read({}, { complete: false }));
    expect([ids(accounts.signedOut()), ids(accounts.working("gmail"))]).toEqual([["ca_1"], ["ca_2"]]);
  });

  it("writes nothing while nothing changes", () => {
    const { accounts, read, file } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    writeFileSync(file, "untouched");
    accounts.saw(read({ gmail: [active("ca_1")] }));
    expect(readFileSync(file, "utf8")).toBe("untouched");
  });
});

describe("an account the person signed in to again", () => {
  const signedOut = (alias?: string) => {
    const s = setup();
    s.accounts.saw(s.read({ gmail: [active("ca_old", alias)] }));
    s.accounts.saw(s.read({ gmail: [expired("ca_old", alias)] }));
    return s;
  };

  it("takes the place of the one that was signed out", () => {
    const { accounts, read } = signedOut();
    expect(ids(accounts.saw(read({ gmail: [active("ca_new")] })).works)).toEqual(["ca_new"]);
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new" } }]);
    expect(accounts.toTell()).toEqual([]);
    accounts.carried("ca_old");
    expect(accounts.successions()).toEqual([]);
  });

  it("takes the place of one that was signed out before this record began", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [expired("ca_old")] }));
    accounts.saw(read({ gmail: [expired("ca_old"), active("ca_new")] }));
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new" } }]);
  });

  it("does so only once it works, and over a restart until everything went along", () => {
    const { accounts, read, open } = signedOut();
    accounts.saw(read({ gmail: [expired("ca_old"), { id: "ca_new", status: "INITIATED" }] }));
    expect(accounts.successions()).toEqual([]);
    accounts.saw(read({ gmail: [expired("ca_old"), active("ca_new")] }, { all: false }));
    expect(open().successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new" } }]);
  });

  it("keeps its name, in any case", () => {
    const { accounts, read } = signedOut("Work");
    accounts.saw(read({ gmail: [expired("ca_old", "Work"), active("ca_new", "work")] }));
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new", alias: "work" } }]);
  });

  it("is not another account under another name, nor one of another app", () => {
    const { accounts, read } = signedOut("Work");
    accounts.saw(read({ gmail: [expired("ca_old", "Work"), active("ca_new", "Private")], outlook: [active("ca_mail", "Work")] }));
    expect(accounts.successions()).toEqual([]);
  });

  it("is not an account that was there all along", () => {
    const s = setup();
    s.accounts.saw(s.read({ gmail: [active("ca_old"), active("ca_2", "Private")] }));
    s.accounts.saw(s.read({ gmail: [expired("ca_old"), active("ca_2", "Private")] }));
    expect(s.accounts.successions()).toEqual([]);
  });

  it("may have got another name when the person signed in again right after removing the old one here", () => {
    const { accounts, read, clock } = setup();
    accounts.saw(read({ gmail: [active("ca_old"), active("ca_2", "Private")] }));
    accounts.saw(read({ gmail: [expired("ca_old"), active("ca_2", "Private")] }));
    expect(accounts.removed("gmail", "ca_old")).toBe(true);
    clock.at += 5 * MINUTE;
    accounts.saw(read({ gmail: [active("ca_2", "Private"), active("ca_new", "Work")] }));
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new", alias: "Work" } }]);
  });

  it("is not guessed when two new ones could be it, in whatever order they are listed, but is the one of its name", () => {
    const after = (old: string | undefined, ...arrived: Listed[]) => {
      const { accounts, read, clock } = signedOut(old);
      accounts.removed("gmail", "ca_old");
      clock.at += 5 * MINUTE;
      accounts.saw(read({ gmail: arrived }));
      return accounts.successions().map((one) => one.to.id);
    };
    const work = active("ca_work", "Work"), home = active("ca_home", "Private"), nameless = active("ca_none");
    for (const both of [[work, home], [home, work]]) expect(after(undefined, ...both)).toEqual([]);
    for (const both of [[work, nameless], [nameless, work]]) {
      expect(after(undefined, ...both)).toEqual(["ca_none"]);
      expect(after("Work", ...both)).toEqual(["ca_work"]);
    }
  });

  it("is another account when both have a name that the person gave", () => {
    for (const [name, replaced] of [["Private", []], ["Work-3f2a1", ["ca_old"]]] as const) {
      const { accounts, read, clock } = signedOut("Work");
      accounts.removed("gmail", "ca_old");
      clock.at += 5 * MINUTE;
      accounts.saw(read({ gmail: [active("ca_new", name)] }));
      expect(accounts.successions().map((one) => one.from)).toEqual(replaced);
    }
  });

  it("is not one that was signed out itself and works again", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1"), active("ca_2", "Private")] }));
    accounts.saw(read({ gmail: [expired("ca_1"), expired("ca_2", "Private")] }));
    expect(ids(accounts.saw(read({ gmail: [active("ca_1"), expired("ca_2", "Private")] })).works)).toEqual(["ca_1"]);
    expect(accounts.successions()).toEqual([]);
    expect(ids(accounts.toTell())).toEqual(["ca_2"]);
  });

  it("does not take the place of one that nobody signed in to again in time", () => {
    const { accounts, read, clock } = signedOut("Work");
    accounts.removed("gmail", "ca_old");
    accounts.saw(read({}));
    clock.at += 2 * HOUR;
    expect(ids(accounts.givenUp())).toEqual(["ca_old"]);
    clock.at += 30 * DAY;
    accounts.saw(read({ gmail: [active("ca_new", "Work")] }));
    expect(accounts.successions()).toEqual([]);
  });

  it("is waited for as long when the old one was removed in another place with the same accounts", () => {
    const { accounts, read, clock } = signedOut("Work");
    accounts.saw(read({}));
    clock.at += 30 * MINUTE;
    expect(accounts.givenUp()).toEqual([]);
    clock.at += HOUR;
    expect(ids(accounts.givenUp())).toEqual(["ca_old"]);
    expect(accounts.givenUp()).toEqual([]);
  });

  it("is not taken from a list that came up short, which can be without its name", () => {
    const { accounts, read } = signedOut("Work");
    accounts.saw(read({ gmail: [expired("ca_old"), active("ca_new")] }, { complete: false }));
    expect(accounts.account("ca_old")).toMatchObject({ alias: "Work" });
    accounts.saw(read({ gmail: [expired("ca_old", "Work"), active("ca_new", "Private")] }));
    expect(accounts.successions()).toEqual([]);
  });

  it("is not chosen from a list that came up short, which can be without another one that could be it", () => {
    const { accounts, read } = signedOut();
    accounts.removed("gmail", "ca_old");
    accounts.saw(read({ gmail: [{ id: "ca_work", alias: "Work", status: "INITIATED" }, { id: "ca_home", alias: "Private", status: "INITIATED" }] }));
    expect(accounts.saw(read({ gmail: [active("ca_work")] }, { complete: false })).works).toEqual([]);
    expect(accounts.successions()).toEqual([]);
    expect(ids(accounts.saw(read({ gmail: [active("ca_work", "Work"), active("ca_home", "Private")] })).works)).toEqual(["ca_work", "ca_home"]);
    expect(accounts.successions()).toEqual([]);
  });

  it("is another one when that removal is long ago", () => {
    const { accounts, read, clock } = signedOut();
    accounts.removed("gmail", "ca_old");
    clock.at += 2 * HOUR;
    accounts.saw(read({ gmail: [active("ca_new", "Work")] }));
    expect(accounts.successions()).toEqual([]);
  });

  it("is still waited for when the person began that sign-in and never finished it", () => {
    const { accounts, read, clock } = signedOut("Work");
    accounts.removed("gmail", "ca_old");
    accounts.signingIn("slack");
    accounts.signingIn("gmail");
    clock.at += 2 * DAY;
    expect(accounts.givenUp()).toEqual([]);
    accounts.saw(read({ gmail: [active("ca_new", "Work")] }));
    expect(accounts.successions().map((one) => one.from)).toEqual(["ca_old"]);
  });

  it("is recognized without a name as the app's only account", () => {
    const { accounts, read } = signedOut("Work");
    accounts.saw(read({ gmail: [expired("ca_old", "Work"), active("ca_new", "omb-retry-7c1f0d52-0b1e-4c56-9a53-0e8f6a1f1c11")] }));
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new" } }]);
  });

  it("is not guessed without a name while another account of the app works, or two are signed out", () => {
    const one = setup();
    one.accounts.saw(one.read({ gmail: [active("ca_old", "Work"), active("ca_2", "Private")] }));
    one.accounts.saw(one.read({ gmail: [expired("ca_old", "Work"), active("ca_2", "Private")] }));
    one.accounts.saw(one.read({ gmail: [expired("ca_old", "Work"), active("ca_2", "Private"), active("ca_new")] }));
    expect(one.accounts.successions()).toEqual([]);
    const two = setup();
    two.accounts.saw(two.read({ gmail: [active("ca_old", "Work"), active("ca_2", "Private")] }));
    two.accounts.saw(two.read({ gmail: [expired("ca_old", "Work"), expired("ca_2", "Private")] }));
    two.accounts.saw(two.read({ gmail: [expired("ca_old", "Work"), expired("ca_2", "Private"), active("ca_new")] }));
    expect(two.accounts.successions()).toEqual([]);
    const nameless = setup();
    nameless.accounts.saw(nameless.read({ gmail: [active("ca_old"), active("ca_2")] }));
    nameless.accounts.saw(nameless.read({ gmail: [expired("ca_old"), expired("ca_2")] }));
    nameless.accounts.saw(nameless.read({ gmail: [expired("ca_old"), expired("ca_2"), active("ca_new")] }));
    expect(nameless.accounts.successions()).toEqual([]);
  });

  it("takes the place of a working one of its name that it was exchanged for between two reads, as in another place with the same accounts", () => {
    const { accounts, read, clock } = setup();
    accounts.saw(read({ gmail: [active("ca_old", "Work"), active("ca_2", "Private")] }));
    clock.at += 3 * DAY;
    accounts.saw(read({ gmail: [active("ca_2", "Private"), active("ca_new", "Work")] }));
    expect(accounts.successions()).toEqual([{ app: "gmail", from: "ca_old", to: { id: "ca_new", alias: "Work" } }]);
  });

  it("takes the place of a working one the person disconnected up to an hour before, and of no other", () => {
    const after = (wait: number, alias?: string) => {
      const { accounts, read, clock } = setup();
      accounts.saw(read({ gmail: [active("ca_old")] }));
      expect(accounts.removed("gmail", "ca_old")).toBe(false);
      accounts.saw(read({}));
      expect(accounts.toTell()).toEqual([]);
      clock.at += wait;
      accounts.saw(read({ gmail: [active("ca_new", alias)] }));
      return accounts.successions().map((one) => one.from);
    };
    expect(after(30 * MINUTE)).toEqual(["ca_old"]);
    expect(after(2 * HOUR)).toEqual([]);
    expect(after(30 * MINUTE, "Private")).toEqual([]);
  });

  it("is not guessed when two working ones of its name went", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1"), active("ca_2")] }));
    accounts.saw(read({ gmail: [active("ca_new")] }));
    expect(accounts.successions()).toEqual([]);
  });

  it("can be signed out and replaced in turn", () => {
    const { accounts, read } = signedOut();
    accounts.saw(read({ gmail: [active("ca_2")] }));
    accounts.saw(read({ gmail: [expired("ca_2")] }));
    expect(ids(accounts.toTell())).toEqual(["ca_2"]);
    accounts.saw(read({ gmail: [active("ca_3")] }));
    expect(accounts.successions().map(({ from, to }) => [from, to.id])).toEqual([["ca_old", "ca_3"], ["ca_2", "ca_3"]]);
    accounts.carried("ca_2");
    expect(accounts.successions().map(({ from, to }) => [from, to.id])).toEqual([["ca_old", "ca_3"]]);
  });
});

describe("which accounts of an app work", () => {
  it("is as last read", () => {
    const { accounts, read } = setup();
    accounts.saw(read({ gmail: [active("ca_1", "Work"), active("ca_2")], github: [active("ca_3")] }));
    accounts.saw(read({ gmail: [expired("ca_1", "Work"), active("ca_2")] }, { all: false }));
    expect(ids(accounts.working("gmail"))).toEqual(["ca_2"]);
    expect(ids(accounts.signedOut())).toEqual(["ca_1"]);
    expect(ids(accounts.working("github"))).toEqual(["ca_3"]);
    accounts.saw(read({ gmail: [] }, { all: false }));
    expect(accounts.working("gmail")).toEqual([]);
  });

  it("forgets one that is gone for three months", () => {
    const { accounts, read, clock } = setup();
    accounts.saw(read({ gmail: [active("ca_1")] }));
    accounts.saw(read({}));
    clock.at += 91 * DAY;
    accounts.saw(read({ github: [active("ca_2")] }));
    expect(accounts.account("ca_1")).toBeUndefined();
  });
});
