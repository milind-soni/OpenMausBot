import type { Action, Run, Scope, createPlatformClient } from "./index.js";
import { patient } from "./patience.js";

type WorkerClient = Pick<ReturnType<typeof createPlatformClient>, "work" | "claim" | "finish">;
export type StepContext = Scope & {
  tenant: string;
  installation: string;
  runId: string;
  step: number;
  action: Action;
  idempotencyKey: string;
  signal: AbortSignal;
};
export type Receipt = { outcome: "completed" | "failed"; receipt: string };
export type Handler = {
  authorize(context: StepContext): Promise<boolean>;
  execute(context: StepContext): Promise<Receipt>;
  lookup?(context: StepContext): Promise<Receipt | undefined>;
};
export type WorkerResult = { runId: string; step: number; state:
  "completed" | "failed" | "blocked" | "unhandled" | "claimed_elsewhere" | "uncertain" | "unavailable" };
export type WorkerConfig = {
  tenant: string;
  installation: string;
  client: WorkerClient;
  handlers: ReadonlyMap<string, Handler>;
  timeoutMs?: number;
};

/** A connected MCP client with server address and credentials selected by the host application. */
export type ToolClient = {
  callTool(request: { name: string; arguments: Record<string, unknown> }, schema: undefined,
    options: { signal: AbortSignal; timeout: number }): Promise<Record<string, unknown>>;
};

export function mcpAction(config: Pick<Handler, "authorize" | "lookup"> & {
  client: ToolClient;
  tool: string;
  arguments(context: StepContext): Record<string, unknown>;
  receipt(result: { structuredContent?: unknown; content?: unknown }, context: StepContext): string;
}): Handler {
  if (!config.tool.trim()) throw new TypeError("Missing MCP tool name");
  return {
    authorize: config.authorize,
    lookup: config.lookup,
    async execute(context) {
      const args = config.arguments(context);
      context.signal.throwIfAborted();
      const result = await config.client.callTool({ name: config.tool, arguments: args },
        undefined, { signal: context.signal, timeout: 30_000 });
      if (result.isError || !Array.isArray(result.content)) throw new Error("Unconfirmed MCP operation");
      return { outcome: "completed", receipt: config.receipt({ structuredContent: result.structuredContent, content: result.content }, context) };
    },
  };
}

async function bounded<T>(signal: AbortSignal, perform: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([perform(), stopped]); }
  finally { signal.removeEventListener("abort", abort!); }
}

/** Only a newly acquired step calls execute. Recovery may look up a receipt, never replay a write. */
export function createWorkflowWorker(config: WorkerConfig) {
  const { tenant, installation, client, timeoutMs = 30_000 } = config;
  if (!tenant || !installation || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new TypeError("Invalid worker configuration");
  }
  const handlers = new Map(config.handlers);

  async function processRun(run: Run, parent?: AbortSignal): Promise<WorkerResult> {
    const step = run.receipts?.length ?? 0;
    const result = (state: WorkerResult["state"]) => ({ runId: run.id, step, state });
    if (run.kind !== "action" || !["approved", "executing"].includes(run.status)) return result("blocked");
    const action = step === 0 ? run.action : run.nextSteps?.[step - 1];
    const handler = action && handlers.get(action.name);
    if (!action || !handler) return result("unhandled");
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    const idempotencyKey = run.id + ":" + step;
    const context: StepContext = { tenant, installation, runId: run.id, step, subject: run.subject,
      resource: run.resource, action, idempotencyKey, signal };
    const options = { idempotencyKey, step, signal };
    let uncertain = run.status === "executing";
    try {
      let receipt: Receipt | undefined;
      if (uncertain) {
        if (!handler.lookup) return result("uncertain");
        receipt = await bounded(signal, () => handler.lookup!(context));
      } else {
        if (!await bounded(signal, () => handler.authorize(context))) return result("blocked");
        signal.throwIfAborted();
        uncertain = true;
        const claim = await client.claim(run.id, action.version, options);
        if (!claim.acquired) return result("claimed_elsewhere");
        if (claim.run.status !== "executing" || claim.run.id !== run.id) return result("uncertain");
        receipt = await bounded(signal, () => handler.execute(context));
      }
      if (!receipt || typeof receipt.receipt !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}$/.test(receipt.receipt)) return result("uncertain");
      await client.finish(run.id, receipt.outcome, receipt.receipt, options);
      return result(receipt.outcome);
    } catch {
      parent?.throwIfAborted();
      return result(uncertain ? "uncertain" : "unavailable");
    }
  }

  type Pass = { after?: number; signal?: AbortSignal };
  const work = (options: Pass) => client.work({ ...options, wait: options.after === undefined ? 0 : 20 });

  async function carryOut(page: Awaited<ReturnType<typeof work>>, parent?: AbortSignal) {
    if (page.tenant !== tenant || page.installation !== installation) throw new Error("Worker installation mismatch");
    const results: WorkerResult[] = [];
    if (!page.runs.length) return { cursor: page.cursor, results };
    const heartbeat = new AbortController();
    const signal = parent ? AbortSignal.any([parent, heartbeat.signal]) : heartbeat.signal;
    const timer = setInterval(() => {
      if (!signal.aborted) void client.work({ signal, wait: 0 }).catch(() => undefined);
    }, 45_000);
    try {
      for (const run of page.runs) {
        signal.throwIfAborted();
        results.push(await processRun(run, signal));
      }
    } finally {
      clearInterval(timer);
      heartbeat.abort();
    }
    return { cursor: page.cursor, results };
  }

  return {
    /** One pass over what is approved now. */
    tick: async (options: Pass = {}) => carryOut(await work(options), options.signal),
    /** Passes until `signal` ends it, waiting for new work in between and through an outage of up to two minutes. */
    async run(signal: AbortSignal, report: (result: WorkerResult) => void) {
      const read = patient(signal);
      let after: number | undefined;
      while (!signal.aborted) {
        try {
          const page = await carryOut(await read(() => work({ after, signal })), signal);
          after = page.cursor;
          for (const item of page.results) report(item);
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
      }
    },
  };
}


/** Supply a worker-owned browser. Each claimed step gets an independent nonpersistent context. */
export function browserAction<Page>(config: Pick<Handler, "authorize" | "lookup"> & {
  browser: { newContext(options: { serviceWorkers: "block"; acceptDownloads: false }): Promise<{
    newPage(): Promise<Page>; close(): Promise<void>;
  }> };
  perform(page: Page, context: StepContext): Promise<Receipt>;
}): Handler {
  return {
    authorize: config.authorize,
    lookup: config.lookup,
    async execute(ctx) {
      ctx.signal.throwIfAborted();
      const context = await config.browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      let closing: Promise<void> | undefined;
      const close = () => closing ??= context.close();
      const abort = () => { void close().catch(() => {}); };
      ctx.signal.addEventListener("abort", abort, { once: true });
      try {
        ctx.signal.throwIfAborted();
        const page = await context.newPage();
        ctx.signal.throwIfAborted();
        return await config.perform(page, ctx);
      } finally {
        ctx.signal.removeEventListener("abort", abort);
        await close();
      }
    },
  };
}
