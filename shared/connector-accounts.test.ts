import { describe, expect, it } from "vitest";

import { accountTitle } from "./connector-account-link.ts";
import { accountSignedOut, accountWorks, nameInApp, revokesOnDelete } from "./connector-accounts.ts";

const account = (id: string, slug: string, status = "ACTIVE") => ({ id, status, toolkit: { slug } });

describe("a connected account's status", () => {
  it("works only when ACTIVE", () => {
    expect(["ACTIVE", "active"].every(accountWorks)).toBe(true);
    expect(["EXPIRED", "INITIATED", "INITIALIZING", "", undefined].some(accountWorks)).toBe(false);
  });

  it("is signed out only on a status that says so", () => {
    expect(["EXPIRED", "REVOKED", "INACTIVE", "FAILED"].every(accountSignedOut)).toBe(true);
    expect(["ACTIVE", "INITIATED", "INITIALIZING", "PENDING", "UNKNOWN", "", undefined].some(accountSignedOut)).toBe(false);
  });
});

describe("how a connected account is called", () => {
  const name = "ada@example.com";

  it("is its label, else its name in the app, else its id, and never a label that only made it unique", () => {
    const retry = "omb-retry-7c1f0d52-0b1e-4c56-9a53-0e8f6a1f1c11";
    expect([{ alias: "Work", name }, { alias: " ", name }, { alias: retry, name }, { name }, { alias: "Work" }, { alias: retry }, {}].map((one) => accountTitle({ id: "ca_1", ...one }, [])))
      .toEqual(["Work", name, name, name, "Work", "ca_1", "ca_1"]);
  });

  it("has its id beside its name where the app has another account: that is what a bot calls it", () => {
    const accounts = [{ id: "ca_1", name }, { id: "ca_2", name: "grace@example.com" }, { id: "ca_3", alias: "Work", name }, { id: "ca_4" }];
    expect(accounts.map((account) => accountTitle(account, accounts))).toEqual([`${name} (ca_1)`, "grace@example.com (ca_2)", "Work", "ca_4"]);
    expect(accountTitle(accounts[0]!, accounts.slice(0, 1))).toBe(name);
  });

  it("is a single readable line of at most 200 characters", () => {
    expect(["ada@example.com", "  Ada  ", "Zoë 👩‍💻 Ltd.", "a".repeat(200)].map(nameInApp)).toEqual(["ada@example.com", "Ada", "Zoë 👩‍💻 Ltd.", "a".repeat(200)]);
    for (const none of [undefined, "", "  ", "a\nb", "a\u0000b", "a\u2028b", "a\u001b[31mb", "\u200b", "\u200b \u2060", "a".repeat(201)]) expect(nameInApp(none)).toBeUndefined();
  });
});

describe("withdrawing the permission when an account is deleted", () => {
  it("happens for a working account", () => {
    const github = account("ca_1", "github");
    expect(revokesOnDelete(github, [github, account("ca_2", "gmail")])).toBe(true);
    expect(revokesOnDelete(github, null)).toBe(true);
  });

  it("never happens for one that is signed out or was never finished", () => {
    for (const status of ["EXPIRED", "REVOKED", "INACTIVE", "FAILED", "INITIATED"]) {
      expect(revokesOnDelete(account("ca_1", "github", status), [])).toBe(false);
    }
  });

  it("waits for the last Google app, since Google withdraws them all at once", () => {
    const gmail = account("ca_1", "gmail");
    for (const slug of ["googledrive", "google_analytics", "youtube", "gmail"]) {
      expect(revokesOnDelete(gmail, [gmail, account("ca_2", slug)])).toBe(false);
    }
    expect(revokesOnDelete(gmail, [gmail, account("ca_2", "googledrive", "EXPIRED"), account("ca_3", "github")])).toBe(true);
    expect(revokesOnDelete(gmail, null)).toBe(false);
  });
});
