import { useState } from "react";

import { t } from "@/lib/i18n";
import { Sheet } from "./Sheet";

/** Asks once before something is deleted for good. `onDelete` answers what went wrong, or nothing. */
export function DeleteSheet({ name, line, onDelete, onClose }: { name: string; line?: string; onDelete: () => Promise<string | void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const go = () => {
    setBusy(true);
    void onDelete().then((failed) => { if (failed) { setProblem(failed); setBusy(false); } else onClose(); });
  };
  return (
    <Sheet title={t("teamList.deleteTitle", { name })} onClose={onClose} data={{ "data-delete-sheet": "" }} action={{ label: t("common.delete"), onPress: go, disabled: busy }}>
      <p role={problem ? "alert" : undefined} className="text-pretty text-center text-[15px] leading-[22px] text-ink-secondary">{problem || line || t("teamList.deleteLine")}</p>
    </Sheet>
  );
}
