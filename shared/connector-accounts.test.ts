import { describe, expect, it } from "vitest";

import { accountSignedOut, accountWorks, revokesOnDelete } from "./connector-accounts.ts";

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
