// Redaction runs on the server's only thread for every engine event, protocol line and tool result, so its work must grow
// with the text, never with its square: a quadratic pattern held a Cloud home's thread for minutes on one tool output of a
// few MB (a base64url blob), and the home stopped answering its health checks.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { expectLinearGrowth } from "../server/testing/growth.ts";
import {
  addHeldSecretScrubber,
  addHeldWordScrubber,
  HELD_SECRET_MASK,
  maskValueAtEnd,
  redactCredentialsInPrefix,
  redactCredentialsInText,
  redactSecretsInPrefix,
  redactSecretsInText,
} from "./redact.ts";

const MB = 1_048_576;
// Random base64url can hold a real key's shape after a dash or underscore (`-sk-…`, `_ghp_…`), which redaction masks by
// design; with neither character there is no word boundary inside, so no key pattern can start in it.
const plainBlob = (bytes: number) => randomBytes(bytes).toString("base64url").replace(/[-_]/gu, "x");
const timed = (text: string) => { const at = performance.now(); const out = redactSecretsInText(text); return { out, ms: performance.now() - at }; };

describe("redactSecretsInText on large text", () => {
  // Each took seconds to minutes before (2 MB of base64url: about 4 minutes, measured; 2 MB of BEGIN lines with no END:
  // about 50 s); now well under a second each. The bound here is wide, so a slow machine never fails it.
  const shapes: Array<[string, () => string]> = [
    ["base64url", () => randomBytes(Math.ceil((2 * MB * 3) / 4)).toString("base64url").slice(0, 2 * MB)],
    ["hyphenated words", () => "ab-".repeat(MB / 3)],
    ["names ending in -key", () => "a-key".repeat(MB / 5)],
    ["JWT-like starts", () => `-eyJ${"a".repeat(30)}`.repeat(MB / 34)],
    ["private key BEGIN lines with no END", () => "fixtures/key.pem:-----BEGIN RSA PRIVATE KEY-----\n".repeat((2 * MB) / 50)],
    ["a long scheme-like run", () => `${"a".repeat(MB)}://`],
  ];
  for (const [name, make] of shapes) {
    it(`takes time in proportion to the text: ${name}`, () => {
      const text = make();
      const { out, ms } = timed(text);
      expect(ms).toBeLessThan(10_000);
      expect(out.length).toBeGreaterThan(0);
    });
  }

  it("takes time in proportion to the text: many secrets of different kinds", () => {
    // Each pattern adds its spans between the ones before it, which moved the whole list for every span.
    const line = "--token abc a_key=v http://u:p@h token=abcdefgh1 ";
    expectLinearGrowth(redactSecretsInText, (size) => line.repeat(size / line.length), 150_000);
  });

  it("still masks what it masked before, the blob around it unchanged", () => {
    const blob = plainBlob(300_000);
    const text = `${blob} MY_SERVICE_API_KEY=abcd1234efgh ${blob}`;
    const out = redactSecretsInText(text);
    expect(out).not.toContain("abcd1234efgh");
    expect(out.startsWith(blob)).toBe(true);
    expect(out.endsWith(blob)).toBe(true);
  });

  it("masks a multi-megabyte quoted value without overflowing the stack", () => {
    const value = "a".repeat(6 * MB);
    const out = redactSecretsInText(`password="${value}"`);
    expect(out).toBe(`password="«redacted ${value.length} chars»"`);
    expect(redactSecretsInText(`X_KEY='${value}'`)).toBe(`X_KEY='«redacted ${value.length} chars»'`);
  });
});

describe("redactSecretsInText: names, schemes, JWTs and key blocks of any length", () => {
  it("masks a secret whose name has a long prefix, the name kept as it was", () => {
    const name = `${"A".repeat(140)}_API_KEY`;
    expect(redactSecretsInText(`${name}=abcd1234efgh`)).toBe(`${name}=«redacted 12 chars»`);
    expect(redactSecretsInText(`${"SEG_".repeat(35)}TOKEN=abcd1234efgh`)).not.toContain("abcd1234efgh");
    expect(redactSecretsInText(`${"b".repeat(140)}-key=v4lue`)).toBe(`${"b".repeat(140)}-key=«redacted 5 chars»`);
    const hyphens = Array.from({ length: 60 }, () => "seg").join("-");
    expect(redactSecretsInText(`${hyphens}-key=v4lue`)).not.toContain("v4lue");
    expect(redactSecretsInText(`${hyphens}_token=abcd1234efgh`)).not.toContain("abcd1234efgh");
  });

  it("masks a URL password after a scheme of 40 characters", () => {
    const scheme = "a".repeat(40);
    expect(redactSecretsInText(`${scheme}://user:hunter2pass@host`)).toBe(`${scheme}://user:«redacted 11 chars»@host`);
    expect(redactSecretsInText("postgres://admin:hunter2pass@db.example.test/app")).not.toContain("hunter2pass");
  });

  it("masks a URL password only after a scheme with a letter in the 32 characters before ://", () => {
    for (const scheme of ["a", "HTTPS", "git+ssh", "9a", "-x.1", `a${"1".repeat(31)}`, `é${"b".repeat(33)}`]) {
      expect(redactSecretsInText(`${scheme}://user:hunter2pass@host`)).toBe(`${scheme}://user:«redacted 11 chars»@host`);
      expect(redactSecretsInPrefix(`${scheme}://user:hunter2pass`)).toBe(`${scheme}://user:«redacted 11 chars»`);
    }
    for (const scheme of ["", " ", "123", "+", "é", "a ", `a${"1".repeat(32)}`]) {
      const url = `${scheme}://user:hunter2pass`;
      expect(redactSecretsInText(`${url}@host`)).toBe(`${url}@host`);
      expect(redactSecretsInPrefix(url)).toBe(url);
    }
  });

  it("masks the password of each URL in a row, whatever joins them", () => {
    expect(redactSecretsInText("a://u:one@b://u:two@c://u:three@d"))
      .toBe("a://u:«redacted 3 chars»@b://u:«redacted 3 chars»@c://u:«redacted 5 chars»@d");
    expect(redactSecretsInText("http://http://u:one@h ://x:two@h,ftp://u:p:q@h"))
      .toBe("http://http://u:«redacted 3 chars»@h ://x:two@h,ftp://u:«redacted 3 chars»@h");
  });

  it("masks a JWT whatever its size, and only from a word boundary to one", () => {
    for (const payload of [40, 12_000, 40_000]) {
      const jwt = `eyJ${"h".repeat(40)}.${"p".repeat(payload)}.${"s".repeat(342)}`;
      expect(redactSecretsInText(`token was ${jwt} here`)).toBe(`token was «redacted ${jwt.length} chars» here`);
    }
    const jwt = `eyJ${"h".repeat(20)}.${"p".repeat(40)}.${"s".repeat(40)}`;
    // Trailing dashes are not part of it; one glued to a word is not one; a short part makes none.
    expect(redactSecretsInText(`(${jwt}--)`)).toBe(`(«redacted ${jwt.length} chars»--)`);
    expect(redactSecretsInText(`x${jwt}`)).toBe(`x${jwt}`);
    expect(redactSecretsInText(`a eyJhhhhhhhh.pppp.ssssssssss b`)).toBe("a eyJhhhhhhhh.pppp.ssssssssss b");
    // In a long run of base64url, after a dash.
    const blob = plainBlob(50_000);
    expect(redactSecretsInText(`${blob}-${jwt} z`)).toBe(`${blob}-«redacted ${jwt.length} chars» z`);
  });

  it("masks each private key block up to its first END, and leaves a BEGIN with no END as it was", () => {
    const block = (body: string) => `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    expect(redactSecretsInText(`a ${block("MIIEsecret1")} b ${block("MIIEsecret22")} c`))
      .toBe(`a -----BEGIN RSA PRIVATE KEY-----\n«redacted 11 chars»\n-----END RSA PRIVATE KEY----- b -----BEGIN RSA PRIVATE KEY-----\n«redacted 12 chars»\n-----END RSA PRIVATE KEY----- c`);
    const open = "-----BEGIN PRIVATE KEY-----\nMIIEnoend";
    expect(redactSecretsInText(open)).toBe(open);
  });
});

describe("redactSecretsInPrefix: a secret the cut left unterminated", () => {
  // The trace title keeps only the first characters of a message, so a pattern that needs its closing token (an END
  // line, the third dot, the `@` after a URL password) finds nothing and the opening stands as readable key material.
  it("masks a private key block whose END line is past the cut", () => {
    const block = `-----BEGIN RSA PRIVATE KEY-----\n${"MIIEkeybody".repeat(40)}`;
    const out = redactSecretsInPrefix(block);
    expect(out).toContain("«redacted");
    expect(out).not.toContain("MIIEkeybody");
    // The whole text, where the END line is still absent, is unchanged: the caller that cut keeps the mask.
    expect(redactSecretsInText(block)).toBe(block);
  });

  it("masks a URL password whose `@` is past the cut", () => {
    const url = `https://admin:${"hunter2".repeat(40)}`;
    expect(redactSecretsInText(url)).toBe(url);
    expect(redactSecretsInPrefix(url)).toBe(`https://admin:«redacted ${"hunter2".repeat(40).length} chars»`);
  });

  it("masks a JWT the cut left with fewer than three parts", () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${"A".repeat(300)}.${"B".repeat(4)}`;
    expect(redactSecretsInText(jwt)).toBe(jwt);
    expect(redactSecretsInPrefix(jwt)).toBe(`«redacted ${jwt.length} chars»`);
    // A run the cut ends mid-part, with only the first dot.
    const two = `eyJ${"h".repeat(40)}.${"p".repeat(200)}`;
    expect(redactSecretsInPrefix(two)).toBe(`«redacted ${two.length} chars»`);
  });

  it("masks a URL password whose scheme is uppercase", () => {
    const url = `HTTPS://admin:${"hunter2".repeat(40)}`;
    expect(redactSecretsInPrefix(url)).toBe(`HTTPS://admin:«redacted ${"hunter2".repeat(40).length} chars»`);
  });

  it("masks a quoted assignment whose closing quote is past the cut", () => {
    const value = "v".repeat(80);
    expect(redactSecretsInText(`api_key="${value}"`)).toBe(`api_key="«redacted ${value.length} chars»"`);
    // No closing quote to match: the whole-text pattern finds nothing, the prefix one keeps the value masked.
    expect(redactSecretsInText(`api_key="${value}`)).toBe(`api_key="${value}`);
    expect(redactSecretsInPrefix(`api_key="${value}`)).toBe(`api_key="«redacted ${value.length} chars»`);
  });

  it("masks a quoted value holding & or * whose closing quote is past the cut", () => {
    expect(redactSecretsInPrefix('password="abc@defgh&')).toBe('password="«redacted 10 chars»');
    expect(redactSecretsInPrefix('password="abc*defgh12')).toBe('password="«redacted 11 chars»');
    expect(redactSecretsInPrefix('--password "abc&defgh*12')).toBe('--password "«redacted 12 chars»');
  });

  it("masks a URL password before a JWT-shaped run inside it can hide the opening", () => {
    const password = `hunter2-eyJ${"a".repeat(300)}`;
    const url = `https://admin:${password}`;
    // The password is masked whole, not just from the `eyJ` run onward.
    expect(redactSecretsInPrefix(url)).toBe(`https://admin:«redacted ${password.length} chars»`);
    expect(redactSecretsInPrefix(url)).not.toContain("hunter2");
  });

  it("does not read a port as a URL password", () => {
    expect(redactSecretsInPrefix("Open http://localhost:3000")).toBe("Open http://localhost:3000");
    expect(redactSecretsInText("Open http://localhost:3000")).toBe("Open http://localhost:3000");
  });

  it("masks a quoted flag or assignment whose closing quote is past the cut", () => {
    const value = "v".repeat(80);
    // A closing quote that is present is kept, whether the value was masked by the whole-text pattern or the tail.
    expect(redactSecretsInPrefix(`--token "${value}"`)).toBe(`--token "«redacted 80 chars»"`);
    expect(redactSecretsInPrefix(`SERVICE_KEY="${value}"`)).toBe(`SERVICE_KEY="«redacted 80 chars»"`);
    // The cut dropped it: only the opening stands, and the value behind it is masked.
    expect(redactSecretsInPrefix(`--password "${value}`)).toBe("--password \"«redacted 80 chars»");
    // A quote in prose opens nothing: no secret name or flag precedes it.
    expect(redactSecretsInPrefix(`She said "I will pay v4.0 tomorrow" and left`)).toBe(`She said "I will pay v4.0 tomorrow" and left`);
  });

  it("masks an unfinished private key block the whole-text path deliberately leaves", () => {
    const open = `-----BEGIN PRIVATE KEY-----\n${"MIIEkeybody".repeat(4)}`;
    expect(redactSecretsInText(open)).toBe(open);
    const masked = redactSecretsInPrefix(open);
    expect(masked).toContain("«redacted");
    expect(masked).not.toContain("MIIEkeybody");
  });

  it("leaves ordinary text and a complete secret as the whole-text redaction does", () => {
    expect(redactSecretsInPrefix("Tidy the CRM please")).toBe("Tidy the CRM please");
    const whole = "why does api_key=sk-ant-oat01-abcdefghijklmnop fail?";
    expect(redactSecretsInPrefix(whole)).toBe(redactSecretsInText(whole));
    expect(redactSecretsInPrefix(whole)).toContain("«redacted");
  });

  it("masks built-in and held credentials without running user word scrubbers in redactCredentialsInPrefix and redactCredentialsInText", () => {
    const removeCred = addHeldSecretScrubber((text) => text.replaceAll("HELDCRED99", HELD_SECRET_MASK));
    const removeWord = addHeldWordScrubber((text) => text.replaceAll("token", HELD_SECRET_MASK));
    try {
      expect(redactCredentialsInPrefix("HELDCRED99 token=FIRSTVALUE1234")).toBe(`${HELD_SECRET_MASK} token=«redacted 14 chars»`);
      expect(redactCredentialsInText("HELDCRED99 token=FIRSTVALUE1234")).toBe(`${HELD_SECRET_MASK} token=«redacted 14 chars»`);
      expect(redactSecretsInPrefix("HELDCRED99 token=FIRSTVALUE1234")).toBe(`${HELD_SECRET_MASK} ${HELD_SECRET_MASK}=«redacted 14 chars»`);
    } finally {
      removeWord();
      removeCred();
    }
  });
});

describe("maskValueAtEnd: a held value the cut left half shown", () => {
  const password = "AbCdEf0123456789".repeat(4);
  it("masks the longest prefix of the value the text ends with", () => {
    expect(maskValueAtEnd(`Check ${password}`, password)).toBe("Check ••••••");
    // The cut kept only the first forty characters of it.
    expect(maskValueAtEnd(password.slice(0, 40), password)).toBe("••••••");
    // A shorter tail than the eight-character floor is not treated as a secret, as the scrub does not.
    expect(maskValueAtEnd(password.slice(0, 7), password)).toBe(password.slice(0, 7));
  });
  it("leaves text the value does not end", () => {
    expect(maskValueAtEnd("Tidy the CRM please", password)).toBe("Tidy the CRM please");
    // Masking by prefix is for an ending: the value at the start is the holder's own `scrub`, which runs first.
    expect(maskValueAtEnd(`${password} and more`, password)).toBe(`${password} and more`);
  });
});
