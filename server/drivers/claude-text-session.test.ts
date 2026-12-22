import { expect, it } from "vitest";
import { openClaudeTextSession, type ClaudeTextLaunch } from "./claude-text-session.ts";

it("gives up a question at once while the CLI still starts, and keeps the session for the next one", async () => {
  let failLaunch!: (error: Error) => void;
  const launching = new Promise<ClaudeTextLaunch>((_resolve, reject) => { failLaunch = reject; });
  const session = openClaudeTextSession({ launch: () => launching, model: "m" });
  const talkedOver = new AbortController();
  const first = session.ask("first", { signal: talkedOver.signal });
  const outcome = first.catch((error: unknown) => error);
  await Promise.resolve();
  const reason = new Error("the person went on");
  talkedOver.abort(reason);
  expect(await outcome).toBe(reason);
  expect(session.closed).toBe(false);

  const second = session.ask("second").catch((error: unknown) => error);
  failLaunch(new Error("no CLI here"));
  expect(await second).toEqual(new Error("no CLI here"));
  expect(session.closed).toBe(true);
});
