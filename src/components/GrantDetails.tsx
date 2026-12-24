import { grantDetails } from "@/lib/always-allowed";
import { t } from "@/lib/i18n";

type AiName = (instanceId: string) => string | undefined;

const where = (tool: { server: string; instance: string }, aiName: AiName) => `${tool.server} · ${aiName(tool.instance) ?? tool.instance}`;

/** What a saved grant is called on a Remove button: its action and where it applies, with the start of a tool's fingerprint so two grants for one tool differ. */
export function grantLabel(entry: string, aiName: AiName, instances?: readonly string[]): string {
  const grant = grantDetails(entry, instances);
  if (grant.kind === "tool") return `${grant.title} (${where(grant, aiName)}, ${grant.instance}, ${grant.tool}, ${grant.fingerprint.slice(0, 8)})`;
  return grant.title;
}

/** One saved "Always allowed" entry in words, with the stored key in full underneath. */
export function GrantDetails({ entry, aiName, instances }: { entry: string; aiName: AiName; instances?: readonly string[] }) {
  const grant = grantDetails(entry, instances);
  if (grant.kind === "other") return <span className="min-w-0 flex-1 break-all font-mono text-[13px] text-ink">{entry}</span>;
  return (
    <div className="min-w-0 flex-1">
      <div className="break-words [overflow-wrap:anywhere] text-[13px] font-medium text-ink">{grant.title}</div>
      {grant.kind === "tool" && <div className="break-words [overflow-wrap:anywhere] text-[12px] text-ink-secondary">{where(grant, aiName)}</div>}
      <div className="text-[12px] text-ink-secondary">{t(grant.kind === "tool" ? "botAccess.always.scopeTool" : "botAccess.always.scopeApp")}</div>
      <div className="mt-0.5 break-all font-mono text-[12px] text-ink-secondary">{entry}</div>
    </div>
  );
}
