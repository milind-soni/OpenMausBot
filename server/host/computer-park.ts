// A conversation whose turn gave up waiting for a computer shows "parked.computer" until that turn resumes, and its
// routine counts it as a turn that carries on by itself. When the parked turn ends without resuming (stopped, cut by
// its routine, expired), nothing will resume it: its conversation goes back to idle, or it looks busy and holds every
// later run of its routine until the app restarts.

type ParkedRoot = { id: string; botId: string; threadId: string };

export function endParkedRoot(parkedSeats: Map<string, string>, root: ParkedRoot,
  activity: (botId: string, threadId: string) => string | undefined, idle: (botId: string, threadId: string) => void): void {
  if (parkedSeats.delete(root.id) && activity(root.botId, root.threadId) === "parked.computer") idle(root.botId, root.threadId);
}
