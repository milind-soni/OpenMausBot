import { useEffect, useRef, useState } from "react";
import { Folder } from "lucide-react";

import { api } from "@/state/api";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { serverFetch } from "@/lib/relay-server";
import { fileUrl, joinPath, PREVIEW_MAX_BYTES, previewKind, TEAM_FILES } from "@/lib/team-files";
import type { TeamFileView, TeamFilesListing } from "../../../shared/team-files";
import { Field, Problem } from "./AutomationSheet";
import { FileChip } from "./FileChip";
import { LIST_ROW, ROW_NAME } from "./look";
import { LoadingRows } from "./ListPage";
import { Sheet } from "./Sheet";
import { FailedLine } from "./TeamPageRow";
import { INPUT } from "./WhenFields";

/** Runs a change and answers why it was refused; `next` is the path a renamed thing has after it. */
type Change = (work: () => Promise<unknown>, next?: string) => Promise<string | void>;
const post = (what: string, body: object) => api(`${TEAM_FILES}/${what}`, { method: "POST", body: JSON.stringify(body) });

/** Names a new folder in `folder`, or gives `entry` another name. */
export function NameSheet({ folder, entry, change, onClose }: { folder: string; entry?: TeamFileView; change: Change; onClose: () => void }) {
  const [name, setName] = useState(entry?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = field.current, dot = entry?.kind === "file" ? entry.name.lastIndexOf(".") : -1;
    input?.focus();
    if (entry) input?.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [entry]);
  const wanted = name.trim();
  const save = () => {
    if (wanted === entry?.name) return onClose();
    setBusy(true);
    const path = joinPath(folder, wanted);
    void change(() => (entry ? post("rename", { from: entry.path, to: path }) : post("folder", { path })), path)
      .then((failed) => { if (failed) { setProblem(failed); setBusy(false); } else onClose(); });
  };
  return (
    <Sheet title={t(entry ? "teamFiles.rename" : "teamFiles.newFolder")} onClose={onClose} data={{ "data-file-name": "" }}
      action={{ label: t(entry ? "teamFiles.save" : "teamFiles.create"), onPress: save, disabled: busy || !wanted }}>
      <Field label={t(entry ? "teamFiles.newName" : "teamFiles.folderName")}><input ref={field} dir="auto" value={name} onChange={(event) => setName(event.target.value)} className={INPUT} /></Field>
      <div className="mt-2 empty:hidden"><Problem>{problem}</Problem></div>
    </Sheet>
  );
}

/** Moves a file or a folder: walk to where it goes, then move it there. */
export function MoveSheet({ entry, from, change, onClose }: { entry: TeamFileView; from: string; change: Change; onClose: () => void }) {
  const [at, setAt] = useState(from);
  const [folders, setFolders] = useState<TeamFileView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [tries, setTries] = useState(0);
  const path = useRef<HTMLDivElement>(null), before = useRef(at);
  useEffect(() => {
    if (before.current !== at) path.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    before.current = at;
  }, [at]);
  useEffect(() => {
    let shown = true;
    setFolders(null);
    setFailed(false);
    void api<TeamFilesListing>(`${TEAM_FILES}?path=${encodeURIComponent(at)}`).then(
      (answer) => { if (shown) setFolders(answer.entries.filter((one) => one.kind === "folder" && one.path !== entry.path)); }, () => { if (shown) setFailed(true); });
    return () => { shown = false; };
  }, [at, entry.path, tries]);
  const save = () => {
    setBusy(true);
    void change(() => post("rename", { from: entry.path, to: joinPath(at, entry.name) })).then((refused) => { if (refused) { setProblem(refused); setBusy(false); } else onClose(); });
  };
  const go = (path: string) => { setProblem(""); setAt(path); };
  return (
    <Sheet title={t("teamFiles.moveTitle", { name: entry.name })} onClose={onClose} data={{ "data-file-move": "" }} action={{ label: t("teamFiles.move"), onPress: save, disabled: busy || at === from }}>
      <div className="-mx-[9px] min-h-[198px] touch:min-h-[222px]">
        <div ref={path} className="pb-2"><FolderPath path={at} onGo={go} /></div>
        {failed ? <FailedLine failure={{ text: t("teamFiles.loadFailed"), again: () => setTries((count) => count + 1) }} /> : folders === null ? <LoadingRows label={t("teamFiles.title")} count={3} /> : (
          <ul className="flex flex-col gap-1">
            {folders.map((one) => <li key={one.path}><button type="button" data-move-to={one.path} onClick={() => go(one.path)} className={cn(LIST_ROW, "hover:bg-ink/[0.045]")}>
              <FileChip icon={Folder} /><span dir="auto" title={one.name} className={ROW_NAME}>{one.name}</span></button></li>)}
          </ul>
        )}
      </div>
      <Problem>{problem}</Problem>
    </Sheet>
  );
}

/** Where a folder is, each step a way back up. */
export function FolderPath({ path, onGo }: { path: string; onGo: (path: string) => void }) {
  const names = path ? path.split("/") : [];
  const steps = [{ label: t("teamFiles.title"), path: "" }, ...names.map((label, at) => ({ label, path: names.slice(0, at + 1).join("/") }))];
  return (
    <nav aria-label={t("teamFiles.title")} className="flex min-w-0 flex-wrap items-center gap-x-1 text-[14px] leading-5 text-ink-tertiary">
      {steps.map((step, at) => (
        <span key={step.path} className="flex min-w-0 max-w-full items-center gap-1">
          {at > 0 && <span aria-hidden="true">/</span>}
          <button type="button" dir="auto" title={step.label} aria-current={at === steps.length - 1 ? "page" : undefined} onClick={() => onGo(step.path)}
            className="truncate rounded px-[9px] outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus aria-[current]:text-ink-secondary touch:h-11">{step.label}</button>
        </span>
      ))}
    </nav>
  );
}

/** A picture or a text file, read here; anything else is downloaded. */
export function PreviewSheet({ entry, onClose }: { entry: TeamFileView; onClose: () => void }) {
  const picture = previewKind(entry.name) === "picture", large = !picture && entry.size > PREVIEW_MAX_BYTES;
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (picture || large) return;
    let shown = true;
    setFailed(false);
    void serverFetch(fileUrl(entry.path)).then((res) => { if (!res.ok) throw new Error(`${res.status}`); return res.text(); }).then((read) => { if (shown) setText(read); }, () => { if (shown) setFailed(true); });
    return () => { shown = false; };
  }, [entry.path, picture, large, tries]);
  return (
    <Sheet title={entry.name} onClose={onClose} className="max-w-[640px]" data={{ "data-file-preview": entry.path }}>
      <div className="flex min-h-[200px] flex-col gap-4">
        {failed ? <FailedLine failure={{ text: t("teamApps.loadFailed"), again: () => setTries((count) => count + 1) }} className="px-0" />
          : large ? <p className="text-[15px] leading-[22px] text-ink-secondary">{t("teamFiles.previewTooLarge")}</p>
            : picture ? <img src={fileUrl(entry.path)} alt={entry.name} onError={() => setFailed(true)} className="mx-auto max-h-[56vh] max-w-full rounded-lg" />
              : <pre data-team-file-preview="" className="whitespace-pre-wrap break-words font-sans text-[15px] leading-[22px] text-ink">{text}</pre>}
        <a href={fileUrl(entry.path, true)} download={entry.name} className="mt-auto self-start rounded text-[15px] leading-5 text-ink-secondary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:flex touch:h-11 touch:items-center">{t("teamFiles.download")}</a>
      </div>
    </Sheet>
  );
}
