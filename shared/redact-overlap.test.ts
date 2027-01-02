// Every pattern reads the same unmasked text, so credentials that overlap or nest are masked whole: a mask put around an
// inner token first once cut the outer pattern short and left part of the outer secret readable.
import { describe, expect, it } from "vitest";

import { redactSecretsInPrefix, redactSecretsInText } from "./redact.ts";

const KEY = `sk-ant-${"a1B2".repeat(6)}`;
const JWT = `eyJ${"h".repeat(10)}.${"p".repeat(10)}.${"s".repeat(10)}`;
const BLOCK = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";

describe("redactSecretsInText: credentials inside credentials", () => {
  it("masks a whole URL password that holds a provider key", () => {
    const password = `pre-${KEY}`;
    expect(redactSecretsInText(`git clone https://user:${password}@example.com/repo`))
      .toBe(`git clone https://user:«redacted ${password.length} chars»@example.com/repo`);
  });

  it("masks a whole assigned value that holds a provider key", () => {
    const value = `abc-${KEY}`;
    expect(redactSecretsInText(`token=${value} done`)).toBe(`token=«redacted ${value.length} chars» done`);
  });

  it("leaves the full stop after a known key that a flag or an assignment names", () => {
    expect(redactSecretsInText(`Deploy it with --token ${KEY}.`)).toBe(`Deploy it with --token «redacted ${KEY.length} chars».`);
    expect(redactSecretsInText(`Use token=${KEY}.`)).toBe(`Use token=«redacted ${KEY.length} chars».`);
    expect(redactSecretsInText("Use --token abcdefgh.")).toBe("Use --token «redacted 9 chars»");
  });

  it("masks a JWT after Bearer once", () => {
    expect(redactSecretsInText(`Authorization: Bearer ${JWT}`)).toBe(`Authorization: Bearer «redacted ${JWT.length} chars»`);
  });

  it("keeps a value that runs into a private key block masked outside the block", () => {
    const out = redactSecretsInText(`password=abcdefgh${BLOCK} after`);
    expect(out).not.toContain("abcdefgh");
    expect(out).not.toContain("MIIEvQ");
    expect(out).toBe("password=«redacted 8 chars»-----BEGIN PRIVATE KEY-----\n«redacted 32 chars»\n-----END PRIVATE KEY----- after");
  });

  it("masks two secrets on one line and is stable when run again", () => {
    for (const text of [`a ${KEY} b ${JWT} c`, `https://u:pre-${KEY}@h token=abc-${KEY}`, `password=abcdefgh${BLOCK}`]) {
      const once = redactSecretsInText(text);
      expect(once).not.toContain("a1B2a1B2");
      expect(redactSecretsInText(once)).toBe(once);
    }
  });

  it("handles a text with a very large number of matches", () => {
    const text = "token=abcdefgh ".repeat(200_000);
    const out = redactSecretsInText(text);
    expect(out).not.toContain("abcdefgh");
    expect(out.startsWith("token=«redacted 8 chars» token=«redacted 8 chars» ")).toBe(true);
  });

  it("masks an open private key block in a prefix, and what runs into it", () => {
    const out = redactSecretsInPrefix("password=abcdefgh-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B");
    expect(out).not.toContain("abcdefgh");
    expect(out).not.toContain("MIIEvQ");
  });

  it("masks a provider key after a quoted private key block, the quoted span cut at the block's end", () => {
    for (const text of [
      `password="prefix-AAAA-----BEGIN PRIVATE KEY-----\\nMIIE-----END PRIVATE KEY-----${KEY}"`,
      `--password "prefix-AAAA-----BEGIN PRIVATE KEY-----\\nMIIE-----END PRIVATE KEY-----${KEY}"`,
      `X_KEY="prefix-AAAA-----BEGIN PRIVATE KEY-----\\nMIIE-----END PRIVATE KEY-----${KEY}"`,
    ]) {
      const out = redactSecretsInText(text);
      expect(out).not.toContain(KEY);
      expect(out).not.toContain("prefix-AAAA");
      expect(out).not.toContain("MIIE");
      expect(out).toContain("-----BEGIN PRIVATE KEY-----");
      expect(redactSecretsInText(out)).toBe(out);
    }
  });
});
