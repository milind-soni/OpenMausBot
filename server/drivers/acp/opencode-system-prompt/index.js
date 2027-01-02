import { readFileSync } from "node:fs";
import { join } from "node:path";

export default {
  id: "openmausbot.system-prompt",
  async setup(ctx) {
    const directory = ctx.options?.directory;
    if (typeof directory !== "string" || !directory) {
      throw new Error("openmausbot.system-prompt needs options.directory");
    }
    await ctx.session.hook("context", (event) => {
      if (!Array.isArray(event.system) || typeof event.sessionID !== "string" || !event.sessionID) return;
      let text;
      try {
        text = readFileSync(join(directory, `${encodeURIComponent(event.sessionID)}.txt`), "utf8");
      } catch {
        return;
      }
      if (text) event.system.push({ type: "text", text });
    });
  },
};
