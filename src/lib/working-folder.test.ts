import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { openHostFolder } from "./open-host-folder";
import { canOpenWorkingFolder, openWorkingFolder, openWorkingFolderProblem } from "./working-folder";

const bot = (extra: object = {}) => ({ id: "scout", cwd: "/projects/site", ...extra });
const answering = (result: string | Error) => {
  const open = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result as "opened";
  });
  return open;
};

beforeEach(() => setLocale("en"));
afterEach(() => vi.unstubAllGlobals());

describe("whether the working folder can be opened here", () => {
  it("needs the desktop app on this computer, a bot of this computer and a folder of its own", () => {
    const open = answering("opened");
    expect(canOpenWorkingFolder(bot(), open)).toBe(true);
    expect(canOpenWorkingFolder(bot({ cwd: "C:\\Projects\\Site" }), open)).toBe(true);
    expect(canOpenWorkingFolder(bot(), undefined)).toBe(false);
    expect(canOpenWorkingFolder({ id: "scout" }, open)).toBe(false);
    expect(canOpenWorkingFolder(bot({ cwd: "" }), open)).toBe(false);
    expect(canOpenWorkingFolder(bot({ cwd: "projects/site" }), open)).toBe(false);
    expect(canOpenWorkingFolder(bot({ cwd: "\\\\fileserver\\share" }), open)).toBe(false);
    expect(canOpenWorkingFolder(bot({ id: "cloud:scout" }), open)).toBe(false);
    expect(canOpenWorkingFolder(bot({ id: "s0123abcd:scout" }), open)).toBe(false);
    expect(canOpenWorkingFolder(undefined, open)).toBe(false);
  });

  it("is not asked of a browser, or of a window connected to another computer", () => {
    vi.stubGlobal("window", { ogb: { openFolder: answering("opened") } });
    expect(canOpenWorkingFolder(bot())).toBe(true);
    vi.stubGlobal("window", { ogb: { openFolder: answering("opened"), remoteClient: { active: true } } });
    expect(canOpenWorkingFolder(bot())).toBe(false);
    vi.stubGlobal("window", { ogb: {} });
    expect(canOpenWorkingFolder(bot())).toBe(false);
  });
});

describe("opening the working folder", () => {
  it("gives the desktop the folder, and says how it went", async () => {
    const open = answering("opened");
    expect(await openWorkingFolder(bot(), open)).toBe("opened");
    expect(open).toHaveBeenCalledWith("/projects/site");
    expect(await openWorkingFolder(bot(), answering("missing"))).toBe("missing");
    for (const refusal of ["not-folder", "invalid", "failed"]) expect(await openWorkingFolder(bot(), answering(refusal))).toBe("failed");
    expect(await openWorkingFolder(bot(), answering(new Error("refused")))).toBe("failed");
  });

  it("asks for nothing that cannot be opened here", async () => {
    const open = answering("opened");
    expect(await openWorkingFolder(bot({ id: "cloud:scout" }), open)).toBe("unavailable");
    expect(await openWorkingFolder({ id: "scout" }, open)).toBe("unavailable");
    expect(open).not.toHaveBeenCalled();
  });

  it("takes an absolute path of this computer only", async () => {
    const open = answering("opened");
    expect(await openHostFolder("/tmp", open)).toBe("opened");
    expect(await openHostFolder("relative/one", open)).toBe("unavailable");
    expect(await openHostFolder("//fileserver/share", open)).toBe("unavailable");
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("what a folder that did not open says", () => {
  it("says what to do when it is gone, and that it did not open otherwise", () => {
    expect(openWorkingFolderProblem("missing")).toBe(t("botAccess.folder.gone"));
    for (const result of ["failed", "unavailable"] as const) expect(openWorkingFolderProblem(result)).toBe(t("botAccess.folder.notOpened"));
    expect(openWorkingFolderProblem("opened")).toBe("");
  });
});
