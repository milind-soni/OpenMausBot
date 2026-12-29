import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { intlLocale, t } from "@/lib/i18n";
import { rankedVoices, roomVoices, voiceLocale, type RoomVoice } from "@/lib/meeting-voices";
import { speaker } from "@/lib/tts";
import { api, type Bot, type ConfigStatus } from "@/state/store";
import { useStoreActions } from "@/state/store-select";
import { BotAvatar } from "./Avatar";
import { Select } from "./Select";

export function MeetingVoices({ members, enabled, onClose, onStart, onOther }: {
  members: Bot[]; enabled: boolean; onClose(): void; onStart(): void; onOther?(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const { dispatch, flushBotPatches } = useStoreActions();
  const [voices, setVoices] = useState<RoomVoice[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState<string>();
  const locale = intlLocale();
  const defaults = roomVoices(members, voices, locale);
  const pick = (bot: Bot) => choices[bot.id] ?? defaults[bot.id];
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => { el.close(); };
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setLoading(true);
    setError("");
    void api<{ voices: RoomVoice[]; error?: string }>("/api/tts/voices").then(result => {
      if (!live) return;
      const list = rankedVoices(result.voices, locale);
      setVoices(list);
      if (!list.length) setError(result.error || t("voice.macUnavailable"));
    }).catch(() => { if (live) setError(t("voice.macUnavailable")); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [enabled, locale, attempt]);

  async function save() {
    setSaving(true);
    setError("");
    try {
      if (!enabled) {
        const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ tts: { provider: "system" } }) });
        dispatch({ type: "configStatus", config });
        return;
      }
      if (playing) speaker.stop();
      const results = await Promise.all(members.filter(bot => bot.voice !== pick(bot)).map(async bot => {
        const voice = pick(bot);
        dispatch({ type: "updateBot", botId: bot.id, patch: { voice } });
        return (await flushBotPatches(bot.id))?.voice === voice;
      }));
      if (results.includes(false)) throw new Error();
      onStart();
    } catch { setError(t("call.group.saveFailed")); }
    finally { setSaving(false); }
  }

  const matches = voices.filter(v => (v.label + " " + voiceLocale(v)).toLowerCase().includes(query.trim().toLowerCase()));
  const close = () => {
    if (saving) return;
    if (playing) speaker.stop();
    onClose();
  };
  function startLabel() {
    if (!enabled) return t("voice.macBuiltIn");
    if (!voices.length) return t("call.group.retry");
    return t(onOther ? "call.group.start" : "common.save");
  }
  return createPortal(
    <dialog ref={dialog} aria-labelledby={title} onCancel={e => { e.preventDefault(); close(); }}
      className="m-auto w-[min(480px,94vw)] rounded-2xl bg-app p-0 text-ink shadow-xl backdrop:bg-black/30">
      <div className="flex max-h-[85vh] flex-col gap-4 p-5">
        <header>
          <h2 id={title} className="text-lg font-semibold">{t("call.group.voices")}</h2>
          <p className="mt-1 text-[13px] text-ink-secondary">{t(enabled ? "call.group.voiceHint" : "call.group.enableHint")}</p>
        </header>
        {loading && <p role="status">{t("voice.loading")}</p>}
        {!!voices.length && <>
          <input type="search" aria-label={t("call.group.search")} placeholder={t("call.group.search")} value={query}
            onChange={e => setQuery(e.target.value)} className="rounded-lg bg-control px-3 py-2 text-sm" />
          {!matches.length && <p role="status">{t("call.group.noMatch")}</p>}
          <div className="min-h-0 overflow-y-auto">
            {members.map(bot => <div key={bot.id} className="flex items-center gap-2 py-2 text-sm">
              <BotAvatar bot={bot} size={28} state="happy" />
              <span className="w-1/4 truncate font-medium" title={bot.name}>{bot.name}</span>
              <Select className="min-w-0 flex-1" aria-label={bot.name} value={pick(bot)} disabled={saving}
                onChange={e => setChoices({ ...choices, [bot.id]: e.target.value })}>
                {voices.filter(v => v.id === pick(bot) || matches.includes(v)).map(v =>
                  <option key={v.id} value={v.id}>{v.label} · {voiceLocale(v)}</option>)}
              </Select>
              <button type="button" disabled={saving} className="rounded-lg px-2 py-2 font-medium hover:bg-control"
                onClick={() => {
                  if (playing === bot.id) { speaker.stop(); setPlaying(undefined); return; }
                  setPlaying(bot.id);
                  void speaker.speak(t("voice.sample"), { botId: bot.id, voiceId: pick(bot), onError: setError })
                    .finally(() => setPlaying(id => id === bot.id ? undefined : id));
                }}>{t(playing === bot.id ? "chat.stop" : "voice.try")}</button>
            </div>)}
          </div>
        </>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <footer className="flex flex-wrap items-center justify-end gap-2 text-sm">
          {onOther && <button type="button" disabled={saving} className="mr-auto text-ink-secondary" onClick={() => { if (playing) speaker.stop(); onOther(); }}>{t("call.voiceSetup.allSettings")}</button>}
          <button type="button" disabled={saving} onClick={close} className="rounded-lg p-2 hover:bg-control">{t("common.cancel")}</button>
          <button type="button" className="rounded-lg bg-accent px-3 py-2 font-medium text-accent-ink disabled:opacity-50"
            disabled={saving || loading} onClick={() => enabled && !voices.length ? setAttempt(attempt + 1) : void save()}>
            {startLabel()}
          </button>
        </footer>
      </div>
    </dialog>, document.body);
}
