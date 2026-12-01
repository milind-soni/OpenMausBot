import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  ANTIGRAVITY_GMAIL_REFUSAL,
  ANTIGRAVITY_UNKNOWN_ACCOUNT_REFUSAL,
  antigravitySignInRefusal,
  hasStoredSignIn,
  verifyAntigravitySignIn,
} from "./antigravity-eligibility.ts";

describe("Antigravity account eligibility", () => {
  it("refuses personal gmail and googlemail domains, whatever their case or spacing", () => {
    for (const email of ["a@gmail.com", "A@GMAIL.COM", " a@googlemail.com ", "a@GoogleMail.com"]) {
      expect(antigravitySignInRefusal(email), email).toBe(ANTIGRAVITY_GMAIL_REFUSAL);
    }
  });

  it("keeps other domains, including a subdomain and a lookalike suffix", () => {
    for (const email of ["a@example.com", "a@mail.gmail.com", "a@gmail.com.example"]) {
      expect(antigravitySignInRefusal(email), email).toBeNull();
    }
  });

  it("refuses an address it cannot read", () => {
    for (const email of [undefined, "", "   ", "not-an-email", "@gmail.com", "a@"]) {
      expect(antigravitySignInRefusal(email), String(email)).toBe(ANTIGRAVITY_UNKNOWN_ACCOUNT_REFUSAL);
    }
  });
});

describe("hasStoredSignIn", () => {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-eligibility-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const at = (name: string, body: string) => {
    const path = join(directory, name);
    writeFileSync(path, body);
    return path;
  };

  it("recognizes both runtimes' stored sign-in", () => {
    expect(hasStoredSignIn(at("native.json", JSON.stringify({ token: { access_token: "a", expiry: "2099-01-01T00:00:00Z" } })))).toBe(true);
    expect(hasStoredSignIn(at("pinned.json", JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r" })))).toBe(true);
  });

  it("does not treat a fixture or an unreadable file as a sign-in", () => {
    expect(hasStoredSignIn(at("fixture.json", JSON.stringify({ fixture: "offline, not a credential" })))).toBe(false);
    expect(hasStoredSignIn(at("broken.json", "{"))).toBe(false);
    expect(hasStoredSignIn(join(directory, "missing.json"))).toBe(false);
  });
});

describe("verifyAntigravitySignIn", () => {
  it("keeps an allowed account and leaves its sign-in in place", async () => {
    const remove = vi.fn(async () => {});
    expect(await verifyAntigravitySignIn({ tokenPath: "token", remove, account: async () => ({ email: "a@example.com" }) })).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes a refused sign-in before returning its line", async () => {
    const remove = vi.fn(async () => {});
    expect(await verifyAntigravitySignIn({ tokenPath: "token", remove, account: async () => ({ email: "a@gmail.com" }) }))
      .toBe(ANTIGRAVITY_GMAIL_REFUSAL);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("removes a sign-in whose account cannot be read, and one whose lookup throws", async () => {
    for (const account of [async () => undefined, async () => { throw new Error("Google did not answer"); }]) {
      const remove = vi.fn(async () => {});
      expect(await verifyAntigravitySignIn({ tokenPath: "token", remove, account })).toBe(ANTIGRAVITY_UNKNOWN_ACCOUNT_REFUSAL);
      expect(remove).toHaveBeenCalledOnce();
    }
  });
});
