import { useState } from "react";

import { t } from "@/lib/i18n";
import { ConfirmDialog } from "../ConfirmDialog";

/** Asks once before something is deleted for good. `onDelete` answers what went wrong, or nothing. */
export function DeleteSheet({ name, line, onDelete, onClose }: { name: string; line?: string; onDelete: () => Promise<string | void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const go = () => {
    setBusy(true);
    void onDelete().then((failed) => { if (failed) { setProblem(failed); setBusy(false); } else onClose(); });
  };
  return <ConfirmDialog open title={t("teamList.deleteTitle", { name })} body={problem ? <span role="alert">{problem}</span> : line ?? t("teamList.deleteLine")}
    confirmLabel={t("common.delete")} pending={busy} onCancel={onClose} onConfirm={go} />;
}
