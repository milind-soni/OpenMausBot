import { writeFileSync, linkSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { context, dataFolder } from "../../testing/doctor-folders.ts";
import { readersOf, windowsAclCheck } from "./windows-secret-acl.ts";

const owner = "S-1-5-21-1001", user = "S-1-5-21-1002", everyone = "S-1-1-0";
const entry = (sid: string, mask: number, allow = true) => ({ sid, mask, allow });
const file = (path: string) => ({ path, owner, user, descriptor: "fixture", entries: [entry(everyone, 1)] });

it("distinguishes data access from attributes, sync, write and deny rules", () => {
  expect(readersOf({ ...file("fixture"), entries: [
    entry(user, 1), entry(owner, 1), entry("S-1-5-18", 1), entry("S-1-5-32-544", 1),
    entry(everyone, 0x100082), entry(everyone, 1, false),
  ] })).toEqual([]);
  for (const mask of [1, 0x1f01ff, 0x120089, -2147483648, 0x10000000]) {
    expect(readersOf({ ...file("fixture"), entries: [entry(everyone, mask)] })).toEqual([everyone]);
  }
});

it("only examines present regular files on explicit inspection and passes the original ACL to repair", () => {
  const dir = dataFolder(), path = join(dir, "démo 用户.json");
  writeFileSync(path, "{}");
  const inspect = vi.fn(() => new Map([[path, file(path)]])), repair = vi.fn(), note = vi.fn();
  const check = windowsAclCheck({ files: ["démo 用户.json", "missing"], inspect, repair });
  check.check(context(dir, { mode: "start" }));
  expect(inspect).not.toHaveBeenCalled();
  const finding = check.check(context(dir));
  expect(inspect).toHaveBeenCalledExactlyOnceWith([{ path }]);
  expect(finding).toMatchObject({ status: "problem", fixable: true });
  check.fix!(context(dir), finding, { note } as never);
  expect(note).toHaveBeenCalledWith("secret-modes", expect.stringContaining("fixture"), path);
  expect(repair).toHaveBeenCalledWith([file(path)]);
});

it("does not repair unknown ACLs or linked files", () => {
  const dir = dataFolder(), path = join(dir, "config.json");
  writeFileSync(path, "{}");
  const inspect = vi.fn(() => new Map());
  const check = windowsAclCheck({ files: ["config.json"], inspect });
  expect(check.check(context(dir))).toMatchObject({ status: "problem", fixable: false });
  linkSync(path, join(dir, "linked"));
  expect(check.check(context(dir))).toMatchObject({ status: "problem", fixable: false });
  expect(inspect).toHaveBeenLastCalledWith([]);
});
