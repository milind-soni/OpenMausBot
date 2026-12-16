import { describe, expect, it } from "vitest";
import { escapeLiteralDollars } from "./markdown-math";

describe("escapeLiteralDollars", () => {
  it("keeps a $...$ pair inside one paragraph for LF and CRLF line endings", () => {
    expect(escapeLiteralDollars("$a\n\nb$foo$")).toBe("\\$a\n\nb$foo$");
    expect(escapeLiteralDollars("$a\r\n\r\nb$foo$")).toBe("\\$a\r\n\r\nb$foo$");
    expect(escapeLiteralDollars("$a\r\n \r\nb$foo$")).toBe("\\$a\r\n \r\nb$foo$");
  });
});
