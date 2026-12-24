import { AdminOnly } from "../../AdminOnly";
import { UsageSection } from "../../UsageSection";

export function SpendingPage() {
  return <div data-settings-block="summary" className="flex flex-col gap-6"><AdminOnly note="settings.adminOnly.usage"><UsageSection /></AdminOnly></div>;
}
