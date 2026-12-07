// A child process for server/registry-rows-faults.test.ts: opens the Store on OMB_DATA_DIR, starts the thread rows, and
// kills itself (SIGKILL) just before a row COMMIT: after a JSON rename ("save"), after three renames of one turn whose rows
// are one coalesced commit ("saves"), or inside the first backfill ("backfill").
const { Store } = await import("../store.ts");
const { activeThreadRows } = await import("../registry-dual.ts");
const { rowFaults } = await import("../registry-rows.ts");
const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const mode = process.argv[2];
// Windows ends a process a moment after the call returns: nothing may run (the COMMIT least of all) in that moment.
const die = (): never => { process.kill(process.pid, "SIGKILL"); for (;;) {} };
const store = new Store(selection);
if (mode === "backfill") {
  rowFaults.beforeCommit = die;
  activeThreadRows()!.startNow();
} else {
  const rows = activeThreadRows()!;
  rows.startNow();
  const bot = store.bots[0]!, [first, second] = bot.tasks!.map((task) => task.threadId);
  const before = rows.health().commits ?? 0;
  rowFaults.beforeCommit = die;
  store.renameTask(bot.id, first!, "Renamed just before the crash");
  if (mode === "saves") {
    // Three saves in one turn: their rows are one transaction, committed in a later turn (the one killed).
    store.createTask(bot.id, "Created in the same turn", false);
    store.renameTask(bot.id, second!, "Renamed again in the same turn");
    console.log(`commits before the turn's flush: ${(rows.health().commits ?? 0) - before}`);
  }
  await new Promise((resolve) => setImmediate(resolve));
}
console.log("not killed");
