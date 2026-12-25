// A server's start takes longer than most tests that need one, so the tests of a file that change no setting of the
// server take turns on one. Each makes its own bots and rooms, which are deleted when it ends: the next test finds the
// team as a new server has it.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterAll, onTestFinished, vi } from "vitest";

import type { VerificationServer } from "../../scripts/control-omb.ts";
import { request } from "../../scripts/mcp-server.ts";

/** What a test gets of the server it runs on, whether shared or its own. */
export interface ServerTurn {
  session: VerificationServer;
  /** A folder of the test's own, for its gate files. */
  dir: string;
  /** False for what an earlier test's bots left, or still write, in the server's stores and the fake engine's evidence.
   * A turn the server's own Chief takes counts for the test it happens in. */
  own(row: { botId: string }): boolean;
}

const turnOn = (session: VerificationServer, earlier: ReadonlySet<string>): ServerTurn =>
  ({ session, dir: mkdtempSync(join(session.info.dataDir, "test-")), own: (row) => !earlier.has(row.botId) });

/** For a test that needs an environment or a server setting of its own. */
export async function onOwnServer(launch: () => Promise<VerificationServer>, test: (turn: ServerTurn) => Promise<void>): Promise<void> {
  const session = await launch();
  try { await test(turnOn(session, new Set())); } finally { await session.close(); }
}

/** Returns the function that runs one test on the file's shared server, started by the first of them. */
export function sharedServer(launch: () => Promise<VerificationServer>): (test: (turn: ServerTurn) => Promise<void>) => Promise<void> {
  const team = async (session: VerificationServer) => await request("/api/bots?messages=0", {}, session.info.url) as
    { bots: Array<{ id: string; busy?: boolean }>; groups: Array<{ id: string }> };
  const start = async () => {
    const session = await launch();
    return { session, starter: (await team(session)).bots.map((bot) => bot.id), earlier: new Set<string>() };
  };
  type Server = ReturnType<typeof start>;
  /** Out of here while a test has it: one that timed out still runs, and the next must not share with it. */
  let free: Server | undefined;
  const open = new Set<Server>();
  const close = async (server: Server) => {
    open.delete(server);
    await server.then(({ session }) => session.close(), () => {});
  };
  afterAll(() => Promise.all([...open].map(close)));
  return async (test) => {
    const server = free ?? start();
    free = undefined;
    open.add(server);
    try {
      const { session, starter, earlier } = await server;
      await test(turnOn(session, earlier));
      const { bots, groups } = await team(session);
      // The server deletes no room or bot that is still at work.
      const remove = (path: string) => vi.waitFor(() => request(path, { method: "DELETE" }, session.info.url), { timeout: 20_000 });
      for (const room of groups) await remove(`/api/groups/${room.id}`);
      for (const bot of bots.filter(({ id }) => !starter.includes(id))) {
        earlier.add(bot.id);
        await remove(`/api/bots/${bot.id}`);
      }
      // What this test set the server's own bots to do ends before the next one.
      await vi.waitFor(async () => {
        if ((await team(session)).bots.some(({ busy }) => busy)) throw new Error("the server's own bot is still at work");
      }, { timeout: 20_000 });
      free = server;
    } catch (error) {
      // What a failed test left behind must not fail the next one, nor its own retry.
      await close(server);
      throw error;
    }
  };
}

/** The same turns for a file whose tests each launch a server and close it: what `launch` returns is the shared server,
 * whose close() does nothing. The turn ends after the test's own clean-up. */
export function sharedLaunch(launch: () => Promise<VerificationServer>): () => Promise<VerificationServer> {
  const onShared = sharedServer(launch);
  return () => {
    let end!: (failure?: Error) => void;
    const ended = new Promise<void>((resolve, reject) => { end = (failure) => failure ? reject(failure) : resolve(); });
    ended.catch(() => {});
    let turn: Promise<void> | undefined;
    onTestFinished(async ({ task }) => {
      end(task.result?.state === "fail" ? new Error("the test failed") : undefined);
      await turn;
    });
    return new Promise((lend, refuse) => {
      turn = onShared(({ session }) => {
        lend({ ...session, close: async () => {} });
        return ended;
      }).catch(refuse);
    });
  };
}
