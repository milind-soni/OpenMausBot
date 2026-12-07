/** The switch the harness gives the agents proxy where `features.ownWorkers` is on: a person's own conversation, and a worker opened from one (a coordinator). */
export const OWN_WORKERS_ENV = "OMB_OWN_WORKERS";

/** The switch the harness gives the agents proxy in a worker that may open no worker of its own. */
export const OWN_WORKER_THREAD_ENV = "OMB_OWN_WORKER_THREAD";

/** What such a worker is refused, so its list leaves them out. */
export const WORKER_REFUSED_TOOLS: ReadonlySet<string> = new Set(["start_thread", "coordinate_bots"]);

export const WORKER_REASON_MAX = 140;

const WORKER_RULE = "Use for long separate work or a second opinion. Do small or dependent work here. Find Worker model guide with session_search. Check list_models. Pick the cheapest suitable allowed model and effort. Honor named picks or report them blocked. Set report_back and give a reason. Send all briefs, end the turn, and verify the reports before answering. Save routing changes only on request.";

const WORKER_LIMITS = " Use in a person's own conversation, or as a worker to split your brief. Give a short title and complete brief. At most five per turn. A worker's workers open none. For teammates use coordinate_bots. If refused, say what is blocked.";

export const OWN_WORKER_DESCRIPTION = WORKER_RULE + WORKER_LIMITS;

type StartThread = { name: string; description: string; inputSchema: { properties: Record<string, unknown> } };

/** start_thread where the bot picks its own workers: the decision rule, and a reason the worker's row shows. */
export function ownWorkerStartThread<T extends StartThread>(base: T): T {
  return {
    ...base,
    description: OWN_WORKER_DESCRIPTION,
    inputSchema: { ...base.inputSchema, properties: { ...base.inputSchema.properties, reason: { type: "string", maxLength: WORKER_REASON_MAX, description: "Why this model fits." } } },
  };
}
