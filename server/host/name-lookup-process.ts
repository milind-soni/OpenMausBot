// Looks names up for name-lookup.ts, in a process of its own.
import { lookup } from "node:dns";

process.on("message", (host: string) => {
  lookup(host, { all: true }, (error, addresses) => { process.send?.(error ? { host, code: error.code } : { host, addresses }); });
});
process.on("disconnect", () => process.exit(0));
