import { Select } from "@/components/Select";
import { t } from "@/lib/i18n";

export function RunConversationChoice({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-ink">{t("automations.editor.runConversation.label")}</span>
      <Select value={value ? "reuse" : "new"} onChange={(event) => onChange(event.target.value === "reuse")} className="w-full">
        <option value="reuse">{t("automations.editor.runConversation.reuse")}</option>
        <option value="new">{t("automations.editor.runConversation.new")}</option>
      </Select>
    </label>
  );
}
