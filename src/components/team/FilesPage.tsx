import { useEffect, useRef, useState, type DragEvent } from "react";
import { Download, FileText, Folder, FolderInput, FolderPlus, Image, Pencil, Plus, Trash2, Upload as UploadIcon, X } from "lucide-react";

import { capital } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { dataTransferFiles, dataTransferHasFiles } from "@/lib/composer-attachments";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { changedLine, fileUrl, previewKind, TEAM_FILES } from "@/lib/team-files";
import { api } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import type { TeamFileView } from "../../../shared/team-files";
import { DeleteSheet } from "./DeleteSheet";
import { FileChip } from "./FileChip";
import { FolderPath, MoveSheet, NameSheet, PreviewSheet } from "./FileSheets";
import { EmptyList, ListPage, ListRow, LoadingRows, useRowFocus } from "./ListPage";
import { HEADER_BUTTON, LIST_ROW, PRIMARY_BUTTON, ROW_LINE, ROW_NAME } from "./look";
import { RowMenu, under, type MenuPoint, type RowMenuItem } from "./RowMenu";
import { FailedLine } from "./TeamPageRow";
import { useTeamFiles, type Upload } from "./use-team-files";

type Asked = { what: "folder" } | { what: "rename" | "move" | "delete" | "preview"; entry: TeamFileView };

const iconOf = (entry: Pick<TeamFileView, "kind" | "name">) => (entry.kind === "folder" ? Folder : previewKind(entry.name) === "picture" ? Image : FileText);

const lineOf = ({ kind, last, modifiedAt }: TeamFileView) =>
  changedLine({ last: kind === "folder" && last?.action === "uploaded" ? { ...last, action: "changed" } : last }) ?? capital(relativeTime(modifiedAt));

function download(entry: TeamFileView) {
  const link = document.createElement("a");
  link.href = fileUrl(entry.path, true);
  link.download = entry.name;
  link.click();
}

/** The team's folder as one list. Whoever sees it may add to it; a change to a thing is offered to whoever may make it. */
export function FilesPage() {
  const dispatch = useStoreDispatch();
  const files = useTeamFiles(), { listing, uploads } = files;
  const [asked, setAsked] = useState<Asked | null>(null);
  const [adding, setAdding] = useState<MenuPoint | null>(null);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null), depth = useRef(0), wasAdding = useRef(false);
  const entries = listing?.entries ?? [], folder = listing?.path ?? "", at = listing?.path;
  const { list, leaving } = useRowFocus(entries.map((entry) => entry.path));
  const before = useRef(at);
  useEffect(() => {
    const walked = before.current !== undefined && before.current !== at, page = list.current;
    before.current = at;
    if (walked && document.activeElement === document.body) (page?.querySelector<HTMLElement>('[aria-current="page"]') ?? page?.querySelector("button"))?.focus();
  }, [at, list]);
  const close = () => setAsked(null);

  const open = (entry: TeamFileView) => {
    if (entry.kind === "folder") void files.open(entry.path);
    else if (previewKind(entry.name)) setAsked({ what: "preview", entry });
    else download(entry);
  };
  const menuOf = (entry: TeamFileView): RowMenuItem[] => [
    ...(entry.kind === "file" ? [{ label: t("teamFiles.download"), icon: <Download size={16} />, onSelect: () => download(entry) }] : []),
    ...(entry.canDelete ? [
      { label: t("teamFiles.rename"), icon: <Pencil size={16} />, onSelect: () => setAsked({ what: "rename", entry }) },
      { label: t("teamFiles.move"), icon: <FolderInput size={16} />, onSelect: () => setAsked({ what: "move", entry }) },
      { label: t("teamFiles.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: () => setAsked({ what: "delete", entry }) },
    ] : []),
  ];
  const add = (className: string) => (
    <button type="button" data-files-add="" aria-haspopup="menu" aria-expanded={adding !== null} className={className} onPointerDown={() => { wasAdding.current = adding !== null; }}
      onClick={(event) => { if (!wasAdding.current) setAdding(under(event.currentTarget)); wasAdding.current = false; }}><Plus size={16} aria-hidden="true" />{t("common.add")}</button>
  );
  const drag = (over: boolean) => (event: DragEvent) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    depth.current = Math.max(0, depth.current + (over ? 1 : -1));
    setDragging(depth.current > 0);
  };
  const drop = (event: DragEvent) => {
    const held = dragging;
    depth.current = 0;
    setDragging(false);
    if (!held && !dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    const dropped = dataTransferFiles(event.dataTransfer);
    if (dropped.length) files.add(dropped);
    else dispatch({ type: "error", message: t("attach.dropUnavailable") });
  };

  const empty = listing !== null && !entries.length && !uploads.length;
  return (
    <ListPage data-team-files={listing ? String(entries.length) : "loading"} title={t("teamFiles.title")} end={listing && !empty ? add(HEADER_BUTTON) : undefined}
      body={{ className: dragging ? "bg-ink/[0.045]" : undefined, onDragEnter: drag(true), onDragLeave: drag(false), onDragOver: (event) => { if (dataTransferHasFiles(event.dataTransfer)) event.preventDefault(); }, onDrop: drop }}>
      <div ref={list} className="flex flex-1 flex-col">
        <input ref={picker} type="file" multiple hidden data-testid="team-files-picker" onChange={(event) => { const picked = [...(event.target.files ?? [])]; event.target.value = ""; if (picked.length) files.add(picked); }} />
        {folder && <div className="pb-3"><FolderPath path={folder} onGo={(path) => void files.open(path)} /></div>}
        <FailedLine failure={files.failed === null ? null : { text: t("teamFiles.loadFailed"), again: () => void files.open(files.failed!) }} className="pb-4" />
        {!listing && files.failed === null && <LoadingRows label={t("teamFiles.title")} />}
        {empty && <EmptyList line={t("teamFiles.empty.title")}>{add(PRIMARY_BUTTON)}</EmptyList>}
        {listing && !empty && <ul aria-label={t("teamFiles.title")} className="flex flex-col gap-1">
          {uploads.map((one) => <UploadRow key={one.id} upload={one} onAgain={() => files.retry(one)} onDismiss={() => files.dismiss(one.id)} />)}
          {entries.map((entry) => <ListRow key={entry.path} data-team-file={entry.path} face={<FileChip icon={iconOf(entry)} />} name={entry.name}
            line={lineOf(entry)} menu={menuOf(entry)} onOpen={() => open(entry)} />)}
        </ul>}
      </div>
      {dragging && <p className="pointer-events-none sticky bottom-8 self-center rounded-full bg-raised px-4 py-2 text-[15px] leading-5 text-ink">{t("teamFiles.drop")}</p>}
      {adding && <RowMenu at={adding} label={t("common.add")} onClose={() => setAdding(null)} items={[
        { label: t("teamFiles.uploadFiles"), icon: <UploadIcon size={16} />, onSelect: () => picker.current?.click() },
        { label: t("teamFiles.newFolder"), icon: <FolderPlus size={16} />, onSelect: () => setAsked({ what: "folder" }) },
      ]} />}
      {asked?.what === "folder" && <NameSheet folder={folder} change={files.change} onClose={close} />}
      {asked?.what === "rename" && <NameSheet folder={folder} entry={asked.entry} onClose={close} change={(work, next) => { leaving(asked.entry.path, next); return files.change(work); }} />}
      {asked?.what === "move" && <MoveSheet entry={asked.entry} from={folder} onClose={close} change={(work) => { leaving(asked.entry.path); return files.change(work); }} />}
      {asked?.what === "preview" && <PreviewSheet entry={asked.entry} onClose={close} />}
      {asked?.what === "delete" && <DeleteSheet name={asked.entry.name} line={asked.entry.kind === "folder" ? t("teamFiles.deleteFolderLine") : undefined} onClose={close}
        onDelete={() => { leaving(asked.entry.path); return files.change(() => api(`${TEAM_FILES}/delete`, { method: "POST", body: JSON.stringify({ path: asked.entry.path }) })); }} />}
    </ListPage>
  );
}

const SMALL = "shrink-0 rounded-full text-[15px] leading-5 text-ink-secondary outline-none hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus";

function UploadRow({ upload, onAgain, onDismiss }: { upload: Upload; onAgain: () => void; onDismiss: () => void }) {
  const failed = upload.state === "failed", { name } = upload.file;
  return (
    <li data-team-upload={upload.state} className={cn(LIST_ROW, failed && "h-auto min-h-[54px] py-[7px]")}>
      <FileChip icon={iconOf({ kind: "file", name })} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" title={name} className={ROW_NAME}>{name}</span>
        <span role={failed ? "alert" : "status"} title={upload.problem} className={cn(ROW_LINE, failed && "whitespace-normal text-ink")}>{failed ? upload.problem : t(upload.state === "sending" ? "teamFiles.uploadingLine" : "teamFiles.waiting")}</span>
      </span>
      {failed && <span className="-me-1 flex shrink-0 items-center">
        <button type="button" onClick={onAgain} className={`${SMALL} h-9 px-3 touch:h-11`}>{t("common.tryAgain")}</button>
        <button type="button" onClick={onDismiss} aria-label={t("common.close")} className={`${SMALL} flex size-9 items-center justify-center touch:size-11`}><X size={16} aria-hidden="true" /></button>
      </span>}
    </li>
  );
}
