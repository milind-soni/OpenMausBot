/** The banner a live `notify` frame asks for under this device's choices; null when the person turned its kind off. */
export function notifyBanner(frame, choices, { place = null, picture } = {}) {
  if (frame.kind === "done" && !(frame.routine ? choices.reports : choices.finished)) return null;
  const spend = frame.kind === "spend";
  return {
    title: place ? `${place} · ${frame.title}` : frame.title, body: frame.body,
    tag: spend ? "openmausbot:spend" : `openmausbot:${frame.botId}`, picture: spend ? undefined : picture,
    silent: !choices.sounds, botId: frame.botId, threadId: frame.threadId,
  };
}
