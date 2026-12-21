import { reviewedSkillSha256, type SkillRequestAction, type SkillRequestCardData } from "../../shared/skill-request";
import { t } from "@/lib/i18n";
import { joinSkillScanWarnings } from "@/lib/skill-scan-warning";
import type { LocaleKey } from "@/locales";

const REVIEW: Record<SkillRequestAction, readonly [LocaleKey, LocaleKey]> = {
  create: ["skills.request.reviewEnable", "skills.request.reviewEnableRefs"],
  update: ["skills.request.reviewReplace", "skills.request.reviewReplaceRefs"],
  rename: ["skills.request.reviewReplace", "skills.request.reviewReplaceRefs"],
  enable: ["skills.request.reviewTurnOn", "skills.request.reviewTurnOnRefs"],
  disable: ["skills.request.reviewTurnOff", "skills.request.reviewTurnOffRefs"],
  delete: ["skills.request.reviewDelete", "skills.request.reviewDeleteRefs"],
};
const LEGACY: Partial<Record<SkillRequestAction, LocaleKey>> = { create: "skills.request.legacyCreate", update: "skills.request.legacyUpdate" };

function ScanWarnings({ warnings, className = "mt-2" }: { warnings: readonly string[]; className?: string }) {
  if (warnings.length === 0) return null;
  return (
    <div className={`${className} rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning`}>
      <div className="font-semibold">{t("skills.request.scanWarningsTitle")}</div>
      <div className="mt-1">{joinSkillScanWarnings(warnings)}</div>
    </div>
  );
}

/**
 * Security: learned instructions render as inert plain text; the approval hash binds this exact preview to the staged
 * file.
 */
export function SkillRequestPreview({ request }: { request: SkillRequestCardData }) {
  const reviewedSha256 = reviewedSkillSha256(request);
  if (!reviewedSha256) {
    return (
      <>
        <div className="mt-3 rounded-lg border border-danger/30 bg-danger/5 p-3 text-[12px] leading-relaxed text-danger">
          {t(LEGACY[request.action] ?? "skills.request.legacyOther")}
        </div>
        <ScanWarnings warnings={request.warnings} className="mt-3" />
      </>
    );
  }
  return (
    <div className="mt-3 rounded-lg border border-hairline/40 bg-inset p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-secondary">
        <span>
          {t(request.teammates ? "skills.request.reviewTeammates" : REVIEW[request.action][request.references?.length ? 1 : 0])}
        </span>
        <span className="font-mono" title={`sha256 ${reviewedSha256}`}>
          sha256 {reviewedSha256.slice(0, 8)}
        </span>
      </div>
      <div className="mt-1 break-all text-[11px] text-ink-secondary">{t("skills.source", { source: request.source || t("skills.sourceUnknown") })}</div>
      {request.scope && (
        <div className="mt-1 break-all text-[11px] text-ink-secondary">
          scope: {request.scope.isPrivate ? "private" : request.scope.allBots ? "all bots" : [
            ...request.scope.departments.map((department) => `department:${department}`),
            ...request.scope.bots.map((bot) => `bot:${bot}`),
            ...(request.scope.devices ?? []).map((device) => `device:${device}`),
          ].join(", ") || "none"}
        </div>
      )}
      <ScanWarnings warnings={request.warnings} />
      {request.fileTree?.length ? (
        <div className="mt-2 max-h-40 overflow-auto rounded-md bg-card px-2 py-1.5 font-mono text-[11px] leading-relaxed text-ink-secondary">
          {request.fileTree.map((file) => (
            <div key={file.path} className="break-all">
              {file.path} · {file.size} B · {file.sha256.slice(0, 8)}{file.executable ? " · executable" : ""}{file.binary ? " · binary" : ""}
            </div>
          ))}
        </div>
      ) : null}
      {request.diff ? (
        <pre
          tabIndex={0}
          aria-label="SKILL.md diff"
          className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-card px-2 py-1.5 font-mono text-[11px] leading-relaxed text-ink"
        >
          {request.diff}
        </pre>
      ) : null}
      <pre
        tabIndex={0}
        aria-label={t("skills.fullSkill", { name: request.name })}
        className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink"
      >
        {request.preview}
      </pre>
      {request.references?.filter((file) => file.encoding !== "base64").map((file) => (
        <div key={file.path} className="mt-3 border-t border-hairline/40 pt-2">
          <div className="font-mono text-[11px] text-ink-secondary">{file.path}</div>
          <pre
            tabIndex={0}
            aria-label={t("skills.fullFile", { path: file.path, name: request.name })}
            className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink"
          >
            {file.content}
          </pre>
        </div>
      ))}
    </div>
  );
}
