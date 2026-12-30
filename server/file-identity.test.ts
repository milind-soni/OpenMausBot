import { expect, it } from "vitest";

import { fileIdentity } from "./file-identity.ts";

it("tells two files apart whose 64-bit ids are the same as numbers", () => {
  const first = (40n << 48n) + 123_456n, next = first + 1n;
  expect(Number(first)).toBe(Number(next));
  expect(fileIdentity({ dev: 1n, ino: first })).not.toBe(fileIdentity({ dev: 1n, ino: next }));
});
