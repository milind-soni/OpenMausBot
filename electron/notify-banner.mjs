/** The banner a live `notify` frame asks for under this device's choices; null when the person turned its kind off. */
export function notifyBanner(frame, choices, { place = null, picture } = {}) {
  const finished = frame.kind === "done" || (frame.kind === "suggestion" && !frame.urgent);
  if (finished && !(frame.routine ? choices.reports : choices.finished)) return null;
  const spend = frame.kind === "spend";
  return {
    title: place ? `${place} · ${frame.title}` : frame.title, body: frame.body,
    // The next banner of the same bot must not replace an urgent one, nor one urgent chat another.
    tag: spend ? "openmausbot:spend" : `openmausbot:${frame.botId}${frame.urgent ? `:urgent:${frame.threadId}` : ""}`, picture: spend ? undefined : picture,
    silent: !choices.sounds, botId: frame.botId, threadId: frame.threadId,
  };
}
