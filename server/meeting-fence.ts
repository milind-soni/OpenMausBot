// Security invariant: in a live room meeting nothing starts; work a bot takes starts when the meeting ends. A bot there
// works at the Ask level, so anything that changes something waits on the person's yes. These routes would start work
// without one (another bot, a new thread or room, a schedule, a run), so a meeting turn is refused them.
const REFUSED: ReadonlySet<string> = new Set([
  "POST /api/internal/coordinate-bots",
  "POST /api/internal/post-to-room",
  "POST /api/internal/post-to-thread",
  "POST /api/internal/retry-thread",
  "POST /api/internal/threads",
  "POST /api/internal/create-room",
  "POST /api/internal/manage-room",
  "POST /api/internal/create-bot",
  "POST /api/internal/trigger-requests",
  "POST /api/internal/waits",
  "POST /api/internal/check-backs",
  "POST /api/internal/bursts",
  "POST /api/internal/skill-burgers/run",
  "POST /api/internal/skill-burgers/resume",
  "POST /api/internal/vm-exec",
  "POST /api/internal/apps/publish",
  "POST /api/internal/pages/publish",
  "POST /api/internal/meetings/join",
]);

export const MEETING_REFUSAL = "This is a live meeting, so nothing starts now. Take the work with meeting_work (action take) and it starts in its own thread when the meeting ends, then tell the person in one sentence.";

export function meetingRouteRefused(method: string, path: string): boolean {
  return REFUSED.has(`${method.toUpperCase()} ${path}`);
}
