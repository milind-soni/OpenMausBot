import { getQuickJS } from "quickjs-emscripten";

export interface McpCodeDeps {
  listServers(): Promise<unknown>;
  searchTools(query: string): Promise<unknown>;
  callTool(server: string, tool: string, args: unknown, signal: AbortSignal): Promise<unknown>;
}

export interface McpCodeOptions {
  timeoutMs?: number;
  memoryLimitBytes?: number;
  maxCalls?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface McpCodeResult {
  output: string;
  truncated: boolean;
}

export function limitCodeOutput(value: string, maxBytes = 16 * 1024): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return value;
  const marker = Buffer.from("\n[truncated]");
  let end = Math.max(0, maxBytes - marker.length);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + marker.subarray(0, maxBytes).toString("utf8");
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
  return String(error);
}

export async function runMcpCode(code: string, deps: McpCodeDeps, options: McpCodeOptions = {}): Promise<McpCodeResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const memoryLimit = options.memoryLimitBytes ?? 32 * 1024 * 1024;
  const maxCalls = options.maxCalls ?? 20;
  const maxOutput = options.maxOutputBytes ?? 16 * 1024;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(memoryLimit) || memoryLimit < 1
    || !Number.isSafeInteger(maxCalls) || maxCalls < 0 || !Number.isSafeInteger(maxOutput) || maxOutput < 1) {
    throw new Error("Invalid code mode limits");
  }
  if (options.signal?.aborted) throw new Error("Code mode cancelled");
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const quickjs = await getQuickJS();
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(memoryLimit);
  runtime.setMaxStackSize(1024 * 1024);
  runtime.setInterruptHandler(() => Date.now() >= deadline || options.signal?.aborted === true);
  let context: ReturnType<typeof runtime.newContext>;
  try {
    context = runtime.newContext();
  } catch (error) {
    runtime.dispose();
    throw error;
  }
  let closed = false;
  let calls = 0;
  let wake: (() => void) | undefined;
  const changes = new Set<() => void>();
  const deferreds = new Set<ReturnType<typeof context.newPromise>>();
  const notify = () => { wake?.(); wake = undefined; };
  const cancel = () => { controller.abort(); notify(); };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const bridge = context.newFunction("bridge", (requestHandle) => {
      const deferred = context.newPromise();
      deferreds.add(deferred);
      let request: { method: string; args: unknown[] };
      try {
        request = JSON.parse(context.getString(requestHandle)) as typeof request;
        if (!Array.isArray(request.args)) throw new Error("Invalid bridge arguments");
      } catch (error) {
        request = { method: "invalid", args: [String(error)] };
      }
      const invoke = async (): Promise<unknown> => {
        if (closed || controller.signal.aborted || Date.now() >= deadline) throw new Error("Code mode cancelled or timed out");
        if (request.method === "listServers") return deps.listServers();
        if (request.method === "searchTools" && typeof request.args[0] === "string") return deps.searchTools(request.args[0]);
        if (request.method === "call" && typeof request.args[0] === "string" && typeof request.args[1] === "string") {
          if (++calls > maxCalls) throw new Error("Code mode tool call limit exceeded");
          return deps.callTool(request.args[0], request.args[1], request.args[2], controller.signal);
        }
        throw new Error("Invalid code mode call");
      };
      void Promise.resolve().then(invoke).then(
        value => JSON.stringify({ ok: true, value }),
        error => JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      ).catch(error => JSON.stringify({ ok: false, error: String(error) })).then(message => {
        if (closed) return;
        changes.add(() => {
          const result = context.newString(message);
          deferred.resolve(result);
          result.dispose();
        });
        notify();
      });
      return deferred.handle;
    });
    context.setProp(context.global, "__bridge", bridge);
    bridge.dispose();
    const source = `
      const invoke = async (method, ...args) => {
        const result = JSON.parse(await __bridge(JSON.stringify({method, args})));
        if (!result.ok) throw new Error(result.error);
        return result.value;
      };
      const mcp = Object.freeze({
        listServers: () => invoke("listServers"),
        searchTools: query => invoke("searchTools", query),
        call: (server, tool, args) => invoke("call", server, tool, args),
      });
      const tools = new Proxy(Object.create(null), { get: (_, server) =>
        new Proxy(Object.create(null), { get: (_, tool) => args => mcp.call(server, tool, args) }) });
      (async () => { ${code}\n })().then(value => JSON.stringify(value) ?? "null");
    `;
    const evaluated = context.evalCode(source);
    if (evaluated.error) {
      const error = context.dump(evaluated.error);
      evaluated.error.dispose();
      throw new Error(Date.now() >= deadline ? "Code mode timed out" : errorMessage(error));
    }
    const promise = evaluated.value;
    try {
      for (;;) {
        if (options.signal?.aborted) throw new Error("Code mode cancelled");
        if (Date.now() >= deadline) throw new Error("Code mode timed out");
        for (const change of changes) { changes.delete(change); change(); }
        const jobs = runtime.executePendingJobs();
        if (jobs.error) {
          const error = context.dump(jobs.error);
          jobs.error.dispose();
          throw new Error(Date.now() >= deadline ? "Code mode timed out" : errorMessage(error));
        }
        const state = context.getPromiseState(promise);
        if (state.type === "rejected") {
          const error = context.dump(state.error);
          state.error.dispose();
          throw new Error(Date.now() >= deadline ? "Code mode timed out" : errorMessage(error));
        }
        if (state.type === "fulfilled") {
          const output = context.getString(state.value);
          state.value.dispose();
          const bytes = Buffer.from(output);
          if (bytes.length <= maxOutput) return { output, truncated: false };
          let end = maxOutput;
          while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
          return { output: bytes.subarray(0, end).toString("utf8"), truncated: true };
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { wake = undefined; resolve(); }, Math.max(0, deadline - Date.now()));
          wake = () => { clearTimeout(timer); resolve(); };
          if (changes.size) notify();
        });
      }
    } finally {
      promise.dispose();
    }
  } finally {
    closed = true;
    controller.abort();
    options.signal?.removeEventListener("abort", cancel);
    for (const deferred of deferreds) if (deferred.alive) deferred.dispose();
    context.dispose();
    runtime.dispose();
  }
}
