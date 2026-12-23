import { Globe, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { createAdaptiveScheduler } from "@/lib/adaptive-poll";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";

type Choice = { threadId: string; botId: string };

function usePreview<T>(path: string, interval: number) {
  const [data, setData] = useState<T | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      const result = await api<T>(path, { signal, background: true, timeoutMs: 10000 }).catch(() => null);
      if (signal.aborted) return;
      setData(result);
      scheduler.schedule();
    }
    const scheduler = createAdaptiveScheduler(() => interval, () => void read());
    void read();
    return () => { controller.abort(); scheduler.cancel(); };
  }, [path, interval]);
  return data;
}

function Picture({ path, name }: { path: string; name: string }) {
  const frame = usePreview<{ png: string }>(path, 1500);
  return typeof frame?.png === "string" && frame.png ? <img alt={name} className="max-h-[70vh] w-full object-contain" src={`data:image/jpeg;base64,${frame.png}`} />
    : <p role="status">{frame === undefined ? t("home.loading") : t("model.simple.unavailable")}</p>;
}

function Picker({ groupId, members, close }: { groupId: string; members: Bot[]; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState("");
  const path = `/api/groups/${groupId}/browser-previews`;
  const list = usePreview<{ browsers: Choice[] }>(path, 4000);
  const choices = (Array.isArray(list?.browsers) ? list.browsers : []).flatMap(item => {
    if (!item || typeof item.threadId !== "string" || typeof item.botId !== "string") return [];
    const { threadId, botId } = item;
    if (!/^[\w-]+$/.test(threadId) || !/^[\w-]+$/.test(botId)) return [];
    const bot = members.find(member => member.id === botId);
    return bot ? [{ value: `${threadId}/${botId}`, name: bot.name }] : [];
  });
  const active = choices.find(item => item.value === selected);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return createPortal(
    <dialog ref={dialog} onCancel={close} aria-label={t("computer.tab.browser")}
      className="m-auto w-[min(90vw,60rem)] rounded-2xl bg-raised p-5 text-ink shadow-xl backdrop:bg-black/40">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2>{t("computer.tab.browser")} · {t("botAccess.view")}</h2>
        <button type="button" onClick={close} aria-label={t("common.close")} className="rounded-full p-2 hover:bg-ink/10"><X size={18} /></button>
      </div>
      <div className="mb-3 flex flex-wrap gap-2">
        {choices.map(({ value, name }) => <button key={value} type="button" aria-pressed={value === selected}
          className="rounded-lg border border-ink/15 px-3 py-1 hover:bg-ink/5 aria-pressed:bg-ink/10" onClick={() => select(value)}>{name}</button>)}
      </div>
      {!choices.length && <p role="status">{list === undefined ? t("home.loading") : t("model.simple.unavailable")}</p>}
      {active && <Picture key={active.value} path={`${path}/${active.value}`} name={active.name} />}
    </dialog>, document.body);
}

export function RoomBrowsers({ groupId, members }: { groupId: string; members: Bot[] }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-haspopup="dialog" title={t("computer.tab.browser")} aria-label={t("computer.tab.browser")}
      className="rounded-full p-2 hover:bg-ink/10" onClick={() => setOpen(true)}><Globe size={17} /></button>
    {open && <Picker groupId={groupId} members={members} close={() => setOpen(false)} />}
  </>;
}
