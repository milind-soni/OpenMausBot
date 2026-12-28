import { describe, expect, it } from "vitest";
import { movedHome, restoreWorkspacePaths } from "./workspace-backup-paths.ts";

// Rebased paths are joined with the platform's separator, so on Windows they come back with backslashes.
const slashes = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll("\\\\", "/"));

describe("restoreWorkspacePaths", () => {
  it("moves working folders in the old Mac home folder to the new one", () => {
    const paths = restoreWorkspacePaths("/Users/old/.openmausbot", "/Users/new/.openmausbot");
    const bot = { id: "bot", cwd: "/Users/old/maus/site", tasks: [
      { threadId: "t", cwd: "/Users/old/maus/site", resumeCursors: { claude: "kept" } },
      { threadId: "w", cwd: "/Users/old/.openmausbot/task-workspaces/bot/w" },
    ] };
    paths.definitions(bot, "bot");
    expect(slashes(bot)).toEqual({ id: "bot", cwd: "/Users/new/maus/site", tasks: [
      { threadId: "t", cwd: "/Users/new/maus/site", resumeCursors: { claude: "kept" } },
      { threadId: "w", cwd: "/Users/new/.openmausbot/task-workspaces/bot/w" },
    ] });
    expect(paths.text("Work in /Users/old/maus/site and /Users/old/.openmausbot/files. Not /Users/older/x."))
      .toBe("Work in /Users/new/maus/site and /Users/new/.openmausbot/files. Not /Users/older/x.");
    const message = { text: "hi", attachments: [{ path: "/Users/old/Desktop/a.png" }] };
    paths.message(message);
    expect(slashes(message.attachments[0]!.path)).toBe("/Users/new/Desktop/a.png");
    expect(paths.leftBehind()).toBeNull();
  });

  it("moves a Windows home folder the same way", () => {
    const paths = restoreWorkspacePaths("C:\\Users\\Old\\.openmausbot", "D:\\Users\\New\\.openmausbot");
    const room = { id: "room", cwd: "c:\\users\\old\\Projects\\site" };
    paths.definitions(room);
    expect(room.cwd.replaceAll("\\", "/")).toBe("D:/Users/New/Projects/site");
  });

  it("moves paths between Linux home folders whose names differ only by case", () => {
    const paths = restoreWorkspacePaths("/home/Ada/.openmausbot", "/home/ada/.openmausbot");
    const bot = { cwd: "/home/Ada/projects/site", tasks: [{ cwd: "/home/Ada/.openmausbot/workspaces/task" }] };
    const message = { text: "A file", attachments: [{ path: "/home/Ada/Documents/notes.txt" }] };
    paths.definitions(bot, "bot");
    paths.message(message);
    expect(slashes(bot)).toEqual({ cwd: "/home/ada/projects/site", tasks: [{ cwd: "/home/ada/.openmausbot/workspaces/task" }] });
    expect(slashes(message.attachments[0]!.path)).toBe("/home/ada/Documents/notes.txt");
    expect(paths.text("Work in /home/Ada/projects/site. Keep /home/ADAM/projects."))
      .toBe("Work in /home/ada/projects/site. Keep /home/ADAM/projects.");
  });

  it("matches a Windows home folder whatever the case of Users", () => {
    expect(movedHome("C:\\users\\Old\\.openmausbot", "D:\\Users\\New\\.openmausbot")).toEqual(["C:\\users\\Old", "D:\\Users\\New"]);
  });

  it("moves a working folder whose name Windows reserves, like con, between Macs", () => {
    const bot = { cwd: "/Users/old/con/site" };
    const paths = restoreWorkspacePaths("/Users/old/.openmausbot", "/Users/new/.openmausbot");
    paths.definitions(bot, "bot");
    expect(slashes(bot.cwd)).toBe("/Users/new/con/site");
    expect(paths.text("See /Users/old/con/site")).toBe("See /Users/new/con/site");
    const escape = { cwd: "/Users/old/../root/site" };
    paths.definitions(escape, "bot");
    expect(escape.cwd).toBe("/Users/old/../root/site");
  });

  it("leaves paths outside the home folder as they are", () => {
    const room = { cwd: "/Volumes/work/site" };
    restoreWorkspacePaths("/Users/old/.openmausbot", "/Users/new/.openmausbot").definitions(room);
    expect(room.cwd).toBe("/Volumes/work/site");
  });

  it("moves nothing for the same home, a Cloud home, another kind of computer or a data folder set elsewhere", () => {
    expect(movedHome("/Users/ada/.openmausbot", "/Users/ada/.openmausbot")).toBeNull();
    expect(movedHome("/Users/ada/.openmausbot", "/Users/Ada/.openmausbot")).toBeNull();
    expect(movedHome("/Users/ada/.openmausbot", "/var/lib/openmausbot/ada/.openmausbot")).toBeNull();
    expect(movedHome("/Users/ada/.openmausbot", "/home/ada/.openmausbot")).toBeNull();
    expect(movedHome("C:\\Users\\Ada\\.openmausbot", "/Users/ada/.openmausbot")).toBeNull();
    expect(movedHome("/Users/ada/data", "/Users/bo/data")).toBeNull();
    expect(movedHome("/home/ada/.openmausbot", "/home/bo/.openmausbot")).toEqual(["/home/ada", "/home/bo"]);
    const bot = { cwd: "/Users/ada/site" };
    restoreWorkspacePaths("/Users/ada/.openmausbot", "/var/lib/openmausbot/ada/.openmausbot").definitions(bot);
    expect(bot.cwd).toBe("/Users/ada/site");
  });
});
