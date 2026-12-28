// A child process for server/registry-c2-crash.test.ts: opens the flipped registry on the folder given as its first
// argument, makes one save, and kills itself (SIGKILL) at the point the second argument names. Nothing is closed and no
// checkpoint runs, so the folder is what a crash or a power cut at that point leaves.
const { FlippedRegistry } = await import("../registry-flipped.ts");
const { flippedFaults } = await import("../registry-flipped-io.ts");
const [dataDir, mode] = process.argv.slice(2) as [string, string];
// Windows ends a process a moment after the call returns: nothing may run in that moment.
const die = (): never => { process.kill(process.pid, "SIGKILL"); for (;;) {} };
const registry = new FlippedRegistry(undefined, { dataDir, log: () => {} });
const bots = registry.loadBots(), groups = registry.loadGroups();
const saveBots = () => registry.writeBots(bots, true), saveGroups = () => registry.writeGroups(groups);
const bot = { kind: "bot", id: "b1" } as const;
if (mode === "after-row-commit") {
  flippedFaults.afterCommit = die;
  bots[0]!.tasks![0]!.title = "Written just before the crash";
  registry.upsertThread(bot, "t1", "now", saveBots);
} else if (mode === "rows-then-crash") {
  bots[0]!.tasks![0]!.title = "Written today";
  registry.upsertThread(bot, "t1", "now", saveBots);
  bots[0]!.tasks![1]!.title = "Also today";
  registry.upsertThread(bot, "t2", "now", saveBots);
  die();
} else if (mode === "record-before-rename" || mode === "record-after-rename") {
  if (mode === "record-before-rename") flippedFaults.afterCommit = die; else flippedFaults.afterRename = die;
  bots[0]!.name = "Renamed in the crashed save";
  bots[0]!.tasks = [{ threadId: "t-new", title: "Made and shown in the crashed save", createdAt: 9, updatedAt: 9 } as never, ...bots[0]!.tasks!];
  bots[0]!.threadId = "t-new";
  registry.upsertThreads(bot, ["t-new"], "now", saveBots);
} else if (mode === "delete-bot-before-rename") {
  flippedFaults.afterCommit = die;
  registry.deleteOwner({ kind: "bot", id: "b2" }, () => registry.writeBots(bots.filter((one) => one.id !== "b2"), false));
} else if (mode === "between-two-renames") {
  flippedFaults.afterRename = (file) => { if (file === "bots") die(); };
  registry.batch(() => {
    bots[0]!.name = "Half";
    registry.upsertThreads(bot, [], "pass", saveBots);
    groups[0]!.name = "Half";
    registry.upsertThreads({ kind: "group", id: groups[0]!.id }, [], "pass", saveGroups);
  });
}
console.log("not killed");
