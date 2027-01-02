/** The banner a live `notify` frame asks for under this device's choices; null when the person turned its kind off. */
export function notifyBanner(frame, choices, { place = null, picture } = {}) {
  const finished = frame.kind === "done" || ((frame.kind === "suggestion" || frame.kind === "watch") && !frame.urgent);
  if (finished && !(frame.routine ? choices.reports : choices.finished)) return null;
  const spend = frame.kind === "spend";
  const tag = frame.kind === "watch" && frame.urgent ? `openmausbot:${frame.botId}:watch:${frame.threadId}` : frame.urgent ? `openmausbot:${frame.botId}:urgent:${frame.threadId}` : `openmausbot:${frame.botId}`;
  return {
    title: place ? `${place} · ${frame.title}` : frame.title, body: frame.body,
    tag: spend ? "openmausbot:spend" : tag, picture: spend ? undefined : picture,
    silent: !choices.sounds || (frame.kind === "watch" && !frame.urgent), botId: frame.botId, threadId: frame.threadId,
  };
}
