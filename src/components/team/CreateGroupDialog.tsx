import { t } from "@/lib/i18n";
import { Sheet } from "./Sheet";

/** A new group chat: its name and the bots in it. */
export function CreateGroupDialog({ onClose }: { onClose: () => void }) {
  return <Sheet title={t("sidebar.newChannel.title")} onClose={onClose} data={{ "data-create-group": "" }}>{null}</Sheet>;
}
