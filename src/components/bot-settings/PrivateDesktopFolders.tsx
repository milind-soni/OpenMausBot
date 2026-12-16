import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/store";
import { inputCls } from "./field";

type Folder = { path: string; editable: boolean };
type Access = { folders: Folder[]; locked: boolean };

export function folderAccess(value: unknown): Access {
  const result = value as Partial<Access> | null;
  if (!Array.isArray(result?.folders) || typeof result.locked !== "boolean" ||
      !result.folders.every(f => f && typeof f.path === "string" && f.path && typeof f.editable === "boolean")) {
    throw new Error(t("computerSharing.loadFailed"));
  }
  return { locked: result.locked, folders: result.folders };
}

export function PrivateDesktopFolders({ botId }: { botId: string }) {
  const url = `/api/bots/${botId}/local-computer/folders`;
  const [access, setAccess] = useState<Access | null>(null);
  const [draft, setDraft] = useState<Folder[] | null>(null);
  const [path, setPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [conflict, setConflict] = useState(false);
  useEffect(() => {
    let current = true;
    void api<unknown>(url).then(folderAccess).then(result => {
      if (current) setAccess(result);
    }).catch(reason => {
      if (current && !(reason instanceof ApiError && [403, 404, 409].includes(reason.status))) setError(true);
    });
    return () => { current = false; };
  }, [url]);
  if (!access) return error ? <p role="alert">{t("computerSharing.loadFailed")}</p> : null;
  const folders = draft ?? access.folders;
  const add = (value: string) => {
    if (!value || folders.some(folder => folder.path === value)) return;
    setDraft([...folders, { path: value, editable: false }]);
    setPath("");
  };
  const save = async () => {
    setSaving(true);
    setError(false);
    try {
      setAccess(folderAccess(await api<unknown>(url, {
        method: "PUT", body: JSON.stringify({ folders, previous: access.folders }),
      })));
      setDraft(null);
      setConflict(false);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        const latest = await api<unknown>(url).then(folderAccess).catch(() => null);
        if (latest) {
          setAccess(latest);
          if (latest.locked || JSON.stringify(latest.folders) !== JSON.stringify(access.folders)) {
            setConflict(true);
            return;
          }
        }
      }
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  const button = "rounded-lg bg-card px-3 py-1.5 font-medium text-ink disabled:opacity-50";
  return (
    <fieldset data-setting-saving={saving || undefined} aria-busy={saving} disabled={saving} className="mt-3 min-w-0 space-y-2 rounded-xl bg-inset p-3 text-[13px] text-ink">
      <h3 className="font-medium">{t("computerSharing.folders")}</h3>
      <p className="text-[12px] leading-relaxed text-ink-secondary">
        {access.locked ? t("botAccess.foldersLocked") : t("botAccess.foldersHint")}
      </p>
      {conflict && (
        <div className="space-y-2">
          <p role="alert">{t("settings.profile.saveError")}</p>
          <h4 className="font-medium">{t("common.saved")}</h4>
          {access.folders.length === 0 && <p>{t("botPanel.none")}</p>}
          {access.folders.map(folder => (
            <p key={folder.path} className="break-all">
              {t(folder.editable ? "native.lend.readWrite" : "native.lend.readOnly", { path: folder.path })}
            </p>
          ))}
          <button type="button" className={button} onClick={() => {
            setDraft(null);
            setConflict(false);
            setError(false);
          }}>{t("botIdentity.soul.keepSaved")}</button>
          <h4 className="font-medium">{t("chat.draftBlock.title")}</h4>
          {folders.length === 0 && <p>{t("botPanel.none")}</p>}
        </div>
      )}
      {folders.map((folder, i) => (
        <div key={folder.path} className="border-t border-hairline pt-2">
          <div className="break-all" dir="ltr">{folder.path}</div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="flex items-center gap-2">
              <input type="checkbox" disabled={access.locked} checked={folder.editable}
                onChange={() => setDraft(folders.map(f => f === folder ? { ...f, editable: !f.editable } : f))} />
              {t("computerSharing.allowEdits")}
            </label>
            {!access.locked && (
              <button type="button" className="text-ink-secondary" onClick={() => setDraft(folders.filter((_, n) => n !== i))}>
                {t("botAccess.always.removeButton")}
              </button>
            )}
          </div>
        </div>
      ))}
      {!access.locked && (
        <div className="flex flex-wrap items-center gap-2">
          {window.ogb?.pickFolder ? (
            <button type="button" className={button} onClick={async () => {
              const chosen = await window.ogb?.pickFolder?.();
              if (chosen) add(chosen);
            }}>{t("computerSharing.chooseFolder")}</button>
          ) : (
            <>
              <input dir="ltr" className={inputCls + " min-w-0 flex-1"} aria-label={t("skillsFinder.breadcrumbAria")}
                placeholder={t("skillsFinder.breadcrumbAria")} value={path} onChange={event => setPath(event.target.value)} />
              <button type="button" className={button} disabled={!path.trim()} onClick={() => add(path)}>{t("common.add")}</button>
            </>
          )}
          {draft && <button type="button" className={button} onClick={save}>{conflict ? t("memory.overwrite") : t("computerSharing.save")}</button>}
        </div>
      )}
      {error && <p role="alert">{t("files.refusal.other")}</p>}
    </fieldset>
  );
}
