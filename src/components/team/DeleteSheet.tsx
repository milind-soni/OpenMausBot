import { useEffect, useState } from "react";

import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { ConfirmDialog, type ConfirmDialogProps } from "../ConfirmDialog";
import { failureOf } from "./TeamPageRow";

/** Asks once before something is deleted for good. `onDelete` answers what went wrong, or nothing. */
export function DeleteSheet({ name, line, onDelete, onClose, returnFocusRef }: { name: string; line?: string; onDelete: () => Promise<string | void>; onClose: () => void } & Pick<ConfirmDialogProps, "returnFocusRef">) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const go = () => {
    setBusy(true);
    void onDelete().then((failed) => { if (failed) { setProblem(failed); setBusy(false); } else onClose(); });
  };
  return <ConfirmDialog open title={t("teamList.deleteTitle", { name })} body={problem ? <span role="alert">{problem}</span> : line ?? t("teamList.deleteLine")}
    confirmLabel={t("common.delete")} pending={busy} onCancel={() => { if (!busy) onClose(); }} onConfirm={go} returnFocusRef={returnFocusRef} />;
}

const LIST = { get current() { return document.querySelector<HTMLElement>("[data-sidebar-root]"); } };

/** Deletes a bot or a group chat, `id`, and stays with what went wrong. It closes once that is gone, whoever deleted it. */
export function DeleteForGood({ id, onClose }: { id: string; onClose: () => void }) {
  const { dispatch, state } = useStoreRef();
  const bot = useStoreSelector((all) => all.bots.find((one) => one.id === id)), group = useStoreSelector((all) => all.groups.find((one) => one.id === id));
  const gone = !bot && !group;
  useEffect(() => { if (gone) onClose(); }, [gone, onClose]);
  if (gone) return null;
  const remove = () => new Promise<string>((failed) => {
    if (state().selectedId === id) dispatch({ type: "toggleSettings", open: false });
    const onError = (cause: unknown) => failed(failureOf(cause, t("teamFiles.error.failed"), () => {}).text);
    dispatch(bot ? { type: "deleteBot", botId: id, onError } : { type: "deleteGroup", groupId: id, onError });
  });
  return <DeleteSheet name={bot ? bot.name : groupDisplayName(group!)} line={t(bot ? "teamList.deleteBot" : "room.delete.body")} onDelete={remove} onClose={onClose} returnFocusRef={LIST} />;
}
