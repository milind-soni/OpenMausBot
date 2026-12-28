// Looks names up for name-lookup.ts, in a process of its own.
import { lookup } from "node:dns";

process.on("message", ({ id, host }: { id: number; host: string }) => {
  lookup(host, { all: true }, (error, addresses) => { process.send?.(error ? { id, host, code: error.code } : { id, host, addresses }); });
});
process.on("disconnect", () => process.exit(0));
