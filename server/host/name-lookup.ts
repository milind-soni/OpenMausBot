// The system's own lookup of a name that may never be answered. libuv runs two getaddrinfo calls at once for the whole
// process and can't stop one (about 10 s each with glibc), so two such names here would hold up every other lookup, an AI
// model's among them. They run in a helper process instead, which is stopped soon after nobody waits for a name.
import { spawn, type ChildProcess } from "node:child_process";
import type { LookupAddress } from "node:dns";

import { SPAWNED_PROXIES } from "../proxy-paths.ts";

const ANSWER_MS = 4_000;
const IDLE_MS = 2_000;

/** The helper could not run, which says nothing about the name. */
export class NameLookupUnavailable extends Error {}

interface Asked { id: number; addresses: Promise<LookupAddress[]>; answer(addresses: LookupAddress[]): void; fail(error: Error): void; timer: NodeJS.Timeout }
const asked = new Map<string, Asked>();
let lastId = 0;
let helper: ChildProcess | undefined;
let idle: NodeJS.Timeout | undefined;

function stop(): void {
  const stopped = helper;
  helper = undefined;
  stopped?.kill();
}

function settle(host: string, result: LookupAddress[] | Error): void {
  const entry = asked.get(host);
  if (!entry) return;
  clearTimeout(entry.timer);
  asked.delete(host);
  if (result instanceof Error) entry.fail(result);
  else entry.answer(result);
  if (!asked.size) idle = setTimeout(stop, IDLE_MS).unref();
}

function lost(gone: ChildProcess | undefined): void {
  if (gone !== helper) return;
  helper = undefined;
  for (const host of asked.keys()) settle(host, new NameLookupUnavailable("The name lookup helper could not run."));
}

function start(): ChildProcess {
  const child = spawn(process.execPath, [SPAWNED_PROXIES.nameLookup], {
    env: { ELECTRON_RUN_AS_NODE: "1", UV_THREADPOOL_SIZE: "32" }, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  });
  child.unref();
  child.channel?.unref();
  child.on("message", (reply: { id: number; host: string; code?: string; addresses?: LookupAddress[] }) => {
    if (child === helper && asked.get(reply.host)?.id === reply.id) settle(reply.host, reply.addresses ?? new Error(`No address for this name (${reply.code}).`));
  });
  child.on("error", () => lost(child));
  child.on("exit", () => lost(child));
  return child;
}

/** The addresses of `host`; it fails when there are none, or no answer within ANSWER_MS. Calls for one name share a lookup. */
export function lookUpName(host: string): Promise<LookupAddress[]> {
  const pending = asked.get(host);
  if (pending) return pending.addresses;
  clearTimeout(idle);
  const timer = setTimeout(() => settle(host, new Error("No answer for this name.")), ANSWER_MS);
  let answer!: Asked["answer"], fail!: Asked["fail"];
  const addresses = new Promise<LookupAddress[]>((resolve, reject) => { answer = resolve; fail = reject; });
  const id = ++lastId;
  asked.set(host, { id, addresses, answer, fail, timer });
  try {
    helper ??= start();
    const used = helper;
    used.send({ id, host }, (error) => { if (error) lost(used); });
  } catch {
    // Without a free file descriptor spawn throws, or returns a child that has no channel to send on.
    lost(helper);
  }
  return addresses;
}
