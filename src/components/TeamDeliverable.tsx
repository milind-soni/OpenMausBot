import { useEffect, useState } from "react";
import { Download, Folder, Paperclip, X } from "lucide-react";
import type { BoardFileRef } from "../../shared/board";
import type { TeamFilesListing } from "../../shared/team-files";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";

export function TeamDownload({ file, className }: { file: BoardFileRef; className?: string }) {
  const version = [file.size, file.modifiedAt].join("-");
  return <a download={file.path.split("/").at(-1)} className={cn("inline-flex min-h-10 max-w-full items-center gap-2 rounded-lg bg-raised px-3 text-[14px] hover:underline max-md:min-h-11", className)}
    href={"/api/team-files/file?download=1&version=" + version + "&path=" + encodeURIComponent(file.path)}>
    <Download size={16} className="shrink-0" /><span className="min-w-0 truncate">{file.path}</span>
  </a>;
}

export function TeamDeliverable({ file, change }: { file?: BoardFileRef; change: (file?: BoardFileRef) => void }) {
  const [folder, setFolder] = useState<string>();
  const [listing, setListing] = useState<TeamFilesListing>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (folder === undefined) return;
    let active = true;
    void api<TeamFilesListing>("/api/team-files?path=" + encodeURIComponent(folder))
      .then(answer => { if (active) setListing(answer); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [folder]);
  const button = "flex min-h-10 max-w-full items-center gap-2 rounded-lg px-2 text-start text-[14px] hover:bg-raised max-md:min-h-11";
  if (file) return <button className={button} type="button" onClick={() => change()}>
    <Paperclip size={16} /><span className="min-w-0 truncate">{file.path}</span><X size={14} />
  </button>;
  if (folder === undefined) return <button className={button + " self-start"} type="button" onClick={() => { setFailed(false); setFolder(""); }}>
    <Paperclip size={16} />{t("home.linkFile")}
  </button>;
  return <div className="max-h-52 overflow-y-auto rounded-lg border border-hairline p-1">
    <button className={button} type="button" onClick={() => { setFailed(false); setFolder(folder ? folder.split("/").slice(0, -1).join("/") : undefined); }}>
      <X size={16} />{folder ? t("home.back") : t("common.close")}
    </button>
    {failed ? <p role="alert">{t("teamFiles.error.notFound")}</p> : listing?.path !== folder ? <p role="status">{t("home.loading")}</p>
      : !listing.entries.length ? <p className="p-2">{t("teamFiles.empty.title")}</p> : listing.entries.map(entry =>
        <button type="button" key={entry.path} className={button} onClick={() => {
          if (entry.kind === "folder") return setFolder(entry.path);
          change({ path: entry.path, modifiedAt: entry.modifiedAt, size: entry.size });
          setFolder(undefined);
        }}>
          {entry.kind === "folder" ? <Folder size={16} /> : <Paperclip size={16} />}<span className="min-w-0 truncate">{entry.name}</span>
        </button>)}
  </div>;
}
