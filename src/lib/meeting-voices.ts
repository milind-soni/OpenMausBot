export type RoomVoice = { id: string; label: string; description?: string };

const novelty = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Hysterical|Jester|Junior|Kathy|Organ|Ralph|Superstar|Trinoids|Whisper|Wobble|Zarvox)$/i;
const robotic = /^(Grandma|Grandpa|Fred|Eddy|Flo|Reed|Rocko|Sandy|Shelley)\b/;
export const voiceLocale = (voice: RoomVoice) => voice.description?.split(" ")[0].replace("_", "-") ?? "";

export function rankedVoices(voices: RoomVoice[], locale: string) {
  const language = locale.split("-")[0];
  const quality = (label: string) => {
    if (/premium/i.test(label)) return 0;
    return /enhanced/i.test(label) ? 2 : 4;
  };
  const rank = (v: RoomVoice) => {
    const tag = voiceLocale(v);
    return (tag.split("-")[0] === language ? 0 : 10) + (tag === locale ? 0 : 1) + (robotic.test(v.label) ? 3 : 0) + quality(v.label);
  };
  return voices.filter(v => !novelty.test(v.label)).sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

export function roomVoices(members: { id: string; voice?: string }[], voices: RoomVoice[], locale: string) {
  const local = voices.filter(v => voiceLocale(v).split("-")[0] === locale.split("-")[0]);
  const pool = local.length ? local : voices;
  const used = new Set(members.map(m => m.voice));
  return Object.fromEntries(members.map((m, index) => {
    const id = voices.find(v => v.id === m.voice)?.id ?? pool.find(v => !used.has(v.id))?.id ?? pool[index % pool.length]?.id ?? "";
    used.add(id);
    return [m.id, id];
  }));
}
