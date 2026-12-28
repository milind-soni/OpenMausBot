// The public self-hosting pages say how to go back after an update, that the old version is not started on data the new one has written, and what a stopped folder copy includes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("self-hosting rollback docs", () => {
  it("says how to go back, to restore the copy from before the update, and what a folder copy includes", () => {
    const backups = read("apps/docs/content/docs/self-hosting/data-and-backups.mdx");
    expect(backups).toMatch(/^## Going back after an update$/m);
    expect(backups).toContain("update.sh --rollback");
    expect(backups).toContain("copy from before the update");
    expect(backups).toContain("Do not start the older version on the folder the newer one has already used");
    expect(backups).toContain("`data` and `.env`");
    expect(backups).toContain("sign-ins of your AIs");

    const install = read("apps/docs/content/docs/self-hosting/deploy-vps.mdx");
    expect(install).toContain("was written by a newer OpenMausBot");
  });
});
