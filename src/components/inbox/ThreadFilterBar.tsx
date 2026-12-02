import { useMemo } from "react";
import { t } from "@/lib/i18n";
import { useActiveLocale } from "@/lib/use-active-locale";
import type { LocaleKey } from "@/locales";
import { PopoverSelect } from "../PopoverSelect";
import type { ThreadFilter, ThreadOwner, ThreadStatus } from "./thread-filter";

const STATUSES: ReadonlyArray<{ status: ThreadStatus; label: LocaleKey }> = [
  { status: "working", label: "inbox.filter.working" },
  { status: "waiting", label: "inbox.filter.waiting" },
  { status: "finished", label: "inbox.filter.finished" },
];

/** Two pickers above the Inbox's conversation lists: whose conversations, and in what state. */
export function ThreadFilterBar({ owners, filter, onChange }: {
  owners: readonly ThreadOwner[]; filter: ThreadFilter; onChange(filter: ThreadFilter): void;
}) {
  const locale = useActiveLocale();
  const ownerOptions = useMemo(() => [{ value: "", label: t("inbox.filter.allOwners") },
    ...owners.map((owner) => ({ value: owner.key, label: owner.name }))], [owners, locale]);
  const statusOptions = useMemo(() => [{ value: "", label: t("inbox.filter.allStatus") },
    ...STATUSES.map((one) => ({ value: one.status, label: t(one.label) }))], [locale]);

  return (
    <div data-inbox-thread-filter className="flex items-center gap-2 border-t border-hairline/40 px-[13px] py-2">
      <div data-inbox-filter-owner className="min-w-0 flex-1">
        <PopoverSelect className="w-full" data-testid="inbox-filter-owner"
          aria-label={t("inbox.filter.owner")} value={filter.owner?.key ?? ""} options={ownerOptions}
          onChange={(next) => onChange({ ...filter, owner: owners.find((owner) => owner.key === next) })} />
      </div>
      <div data-inbox-filter-status className="min-w-0 flex-1">
        <PopoverSelect className="w-full" data-testid="inbox-filter-status"
          aria-label={t("inbox.filter.status")} value={filter.status ?? ""} options={statusOptions}
          onChange={(next) => onChange({ ...filter, status: STATUSES.find((one) => one.status === next)?.status })} />
      </div>
    </div>
  );
}