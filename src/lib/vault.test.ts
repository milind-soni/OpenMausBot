import { describe, expect, it } from "vitest";

import { parseEnv } from "./vault";

describe("a pasted .env file", () => {
  it("keeps each NAME=value line, dropping export, quotes, comments and empty values; a later line wins", () => {
    expect(parseEnv([
      "# Stripe",
      "export STRIPE_SECRET_KEY=sk_test_fake-1   # test mode",
      "NOTION_TOKEN=\"fake \\\"two\\\"\\nline\"",
      "SINGLE='a # b'",
      "EMPTY=",
      "not a line",
      "  SPACED = fake-3  ",
      "STRIPE_SECRET_KEY=sk_test_fake-4",
    ].join("\r\n"))).toEqual([
      { name: "STRIPE_SECRET_KEY", value: "sk_test_fake-4" },
      { name: "NOTION_TOKEN", value: "fake \"two\"\nline" },
      { name: "SINGLE", value: "a # b" },
      { name: "SPACED", value: "fake-3" },
    ]);
  });

  it("drops a trailing comment after a quoted value, and keeps # inside quotes", () => {
    expect(parseEnv([
      'A="secret" # comment',
      "B='sing # le' # comment",
      'C=`back # tick` # comment',
      'D="a\\nb" # comment',
      "E=plain # comment",
      "F='C:\\dir\\' # a Windows folder",
    ].join("\n"))).toEqual([
      { name: "A", value: "secret" },
      { name: "B", value: "sing # le" },
      { name: "C", value: "back # tick" },
      { name: "D", value: "a\nb" },
      { name: "E", value: "plain" },
      { name: "F", value: "C:\\dir\\" },
    ]);
  });

  it("keeps literal hashes and accepts long or Unicode whitespace before values", () => {
    expect(parseEnv('A=' + ' '.repeat(100_000) + 'x#y   # comment\nB=\u2028"quoted # value"')).toEqual([
      { name: "A", value: "x#y" }, { name: "B", value: "quoted # value" },
    ]);
  });

  it("skips an empty value followed by a comment", () => {
    expect(parseEnv("EMPTY= # comment")).toEqual([]);
  });

  it("does not treat an unclosed quote with many backslashes as exponential to parse", () => {
    expect(parseEnv(`A="${"\\".repeat(40)}`)).toEqual([{ name: "A", value: `"${"\\".repeat(40)}` }]);
  });
});
