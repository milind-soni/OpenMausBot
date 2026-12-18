import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { context, dataFolder } from "../../testing/doctor-folders.ts";
import { secretModesCheck } from "./secret-modes.ts";
import { parseAcl, readersOf, windowsAclCheck } from "./windows-secret-acl.ts";

/** `icacls` prints the path on the first line, then one entry per line. */
const OWNER_ONLY = `C:\\data\\config.json NT AUTHORITY\\SYSTEM:(I)(F)
                                        BUILTIN\\Administrators:(I)(F)
                                        DESKTOP-D00RDU5\\deryf:(I)(F)

Successfully processed 1 files; Failed processing 0 files`;

const SHARED = `C:\\data\\config.json NT AUTHORITY\\SYSTEM:(F)
                                        BUILTIN\\Administrators:(F)
                                        DESKTOP-D00RDU5\\deryf:(F)
                                        Everyone:(R)

Successfully processed 1 files; Failed processing 0 files`;

const OWNER = "DESKTOP-D00RDU5\\deryf";

describe("parsing an icacls answer", () => {
  it("reads every entry and knows which are inherited", () => {
    const entries = parseAcl(OWNER_ONLY);
    expect(entries).toHaveLength(3);
    expect(entries.every((entry) => entry.inherited)).toBe(true);
  });

  it("keeps the rights each account was given", () => {
    expect(parseAcl(SHARED).find((entry) => entry.identity === "Everyone")?.rights).toBe("R");
  });

  it("leaves the path off the first line's account", () => {
    expect(parseAcl(OWNER_ONLY, "C:\\data\\config.json")[0]?.identity).toBe("NT AUTHORITY\\SYSTEM");
  });

  it("names the accounts other than the owner that may read the file", () => {
    expect(readersOf({ owner: OWNER, entries: parseAcl(SHARED) })).toEqual(["Everyone"]);
  });

  it("names nobody when only the owner, SYSTEM and the administrators may read it", () => {
    expect(readersOf({ owner: OWNER, entries: parseAcl(OWNER_ONLY) })).toEqual([]);
  });
});

describe("the Windows secret-file ACL check", () => {
  it("reports a secret file that others can read as a problem", () => {
    const data = dataFolder();
    writeFileSync(join(data, "config.json"), "{}");
    const check = windowsAclCheck({
      readMany: (paths) => new Map(paths.map((path) => [path, { owner: OWNER, entries: parseAcl(SHARED) }])),
      apply: () => true,
      files: ["config.json"],
    });
    const finding = check.check(context(data));
    expect(finding.status).toBe("problem");
    expect(finding.summary).toContain("config.json");
  });

  it("accepts a file only the owner, SYSTEM and the administrators can read", () => {
    const data = dataFolder();
    writeFileSync(join(data, "config.json"), "{}");
    const check = windowsAclCheck({
      readMany: (paths) => new Map(paths.map((path) => [path, { owner: OWNER, entries: parseAcl(OWNER_ONLY) }])),
      files: ["config.json"],
    });
    expect(check.check(context(data)).status).toBe("ok");
  });

  it("reads existing file ACLs in one batch", () => {
    const data = dataFolder();
    for (const file of ["config.json", "bots.json"]) writeFileSync(join(data, file), "{}");
    const batches: string[][] = [];
    const check = windowsAclCheck({
      readMany: (paths) => {
        batches.push([...paths]);
        return new Map(paths.map((path) => [path, { owner: OWNER, entries: parseAcl(OWNER_ONLY) }]));
      },
      files: ["config.json", "bots.json", "sessions.json"],
    });
    expect(check.check(context(data)).status).toBe("ok");
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((path) => path.split(/[\\/]/u).pop()).sort()).toEqual(["bots.json", "config.json"]);
  });

  it("reports a file whose ACL it cannot read as not checked, never as private", () => {
    // The house rule: a file this user cannot read is not taken for fine. Saying "only the server's user can read
    // them" about a file nobody could read would be a claim the check did not make.
    const data = dataFolder();
    writeFileSync(join(data, "config.json"), "{}");
    const check = windowsAclCheck({ readMany: () => new Map(), files: ["config.json"] });
    const finding = check.check(context(data));
    expect(finding.status).toBe("problem");
    expect(finding.summary).toContain("config.json");
    expect(finding.summary).toContain("Could not check");
  });

  it("leaves a file that is not there alone", () => {
    const check = windowsAclCheck({ readMany: () => new Map(), files: ["config.json"] });
    expect(check.check(context(dataFolder())).status).toBe("ok");
  });

  it("takes the reading accounts away and keeps the owner's own access", () => {
    const data = dataFolder();
    writeFileSync(join(data, "config.json"), "{}");
    const applied: Array<{ path: string; owner?: string }> = [];
    const check = windowsAclCheck({
      readMany: (paths) => new Map(paths.map((path) => [path, { owner: OWNER, entries: parseAcl(SHARED) }])),
      apply: (path, acl) => { applied.push({ path, owner: acl?.owner }); return true; },
      files: ["config.json"],
    });
    const finding = check.check(context(data));
    expect(finding.status).toBe("problem");
    check.fix!(context(data), finding, { note: () => {} } as never);
    // The repair is given the ACL that was read, so it can take every reading account away and keep the owner.
    expect(applied).toHaveLength(1);
    expect(applied[0]!.owner).toBe(OWNER);
  });
});

describe("secret-modes check on Windows", () => {
  it("looks at the ACL instead of the mode bits", () => {
    const check = secretModesCheck("win32");
    expect(check.id).toBe("secret-modes");
    expect(check.looksAt).toContain("config.json");
  });
});
