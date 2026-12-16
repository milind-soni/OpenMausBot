import { expect, it } from "vitest";
import { folderAccess } from "./PrivateDesktopFolders";

it("keeps a failed read distinct from no shared folders", () => {
  const access = { locked: false, folders: [{ path: "/tmp/example", editable: false }] };
  expect(folderAccess(access)).toEqual(access);
  expect(folderAccess({ locked: true, folders: [] })).toEqual({ locked: true, folders: [] });
  for (const invalid of [{}, null, { locked: false, folders: [{}] }, { folders: [] }]) {
    expect(() => folderAccess(invalid)).toThrow();
  }
});
