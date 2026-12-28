import { useEffect, useState } from "react";
import { ClipboardList } from "lucide-react";

import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { ChatMarkdown } from "../ChatMarkdown";
import { Card, NavRow, NoteRow } from "../bot-panel/rows";

type PlanPageMeta = {
  slug: string;
  title: string;
  kind: "plan" | "handoff";
};

type PlanSnapshot = {
  summary: string;
  pages: PlanPageMeta[];
};

type PlanPageBody = PlanPageMeta & { content: string };

export function PlanPage({ groupId }: { groupId: string }) {
  const [plan, setPlan] = useState<PlanSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [slug, setSlug] = useState<string | null>(null);
  const [page, setPage] = useState<PlanPageBody | null>(null);
  const [pageFailed, setPageFailed] = useState(false);

  const load = () => {
    setFailed(false);
    setPlan(null);
    void api<PlanSnapshot>(`/api/groups/${groupId}/plan`).then(setPlan, () => setFailed(true));
  };

  useEffect(() => { load(); }, [groupId]);

  useEffect(() => {
    if (!slug) { setPage(null); setPageFailed(false); return; }
    let alive = true;
    setPage(null);
    setPageFailed(false);
    void api<PlanPageBody>(`/api/groups/${groupId}/plan/${slug}`).then(
      (body) => { if (alive) setPage(body); },
      () => { if (alive) setPageFailed(true); },
    );
    return () => { alive = false; };
  }, [groupId, slug]);

  useEffect(() => {
    if (!slug) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setSlug(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [slug]);

  if (failed) {
    return (
      <Card>
        <NoteRow>
          {t("room.panel.plan.failed")}{" "}
          <button type="button" onClick={load} className="text-ink underline">{t("room.panel.plan.retry")}</button>
        </NoteRow>
      </Card>
    );
  }
  if (!plan) return <p className="px-1 text-[13px] text-ink-secondary">{t("room.panel.plan.intro")}</p>;

  if (slug) {
    return (
      <div data-room-plan-open={slug}>
        <button type="button" data-room-plan-back="" onClick={() => setSlug(null)} className="mb-3 text-[13px] text-ink-secondary hover:text-ink">
          {t("botPanel.backTo", { page: t("room.panel.plan") })}
        </button>
        {pageFailed ? (
          <p role="alert" className="text-[13px] text-danger">{t("room.panel.plan.failed")}</p>
        ) : page ? (
          <div data-room-plan-content="" dir="auto" className="text-[13px] leading-relaxed text-ink">
            <h3 className="mb-2 text-[15px] font-medium text-ink">{page.title}</h3>
            <ChatMarkdown text={page.content} />
          </div>
        ) : null}
      </div>
    );
  }

  const pages = plan.pages.filter((entry) => entry.kind !== "handoff");
  const handoffs = plan.pages.filter((entry) => entry.kind === "handoff");
  return (
    <div data-room-plan="">
      {plan.summary && <p dir="auto" className="mb-3 px-1 text-[13px] leading-relaxed text-ink-secondary">{plan.summary}</p>}
      {plan.pages.length === 0 ? (
        <p className="px-1 text-[13px] text-ink-secondary">{t("room.panel.plan.empty")}</p>
      ) : (
        <>
          {pages.length > 0 && (
            <Card label={t("room.panel.plan.pages")}>
              <div data-room-plan-kind="plan">
                {pages.map((entry) => (
                  <NavRow key={entry.slug} data-room-plan-page={entry.slug} title={entry.title} onClick={() => setSlug(entry.slug)} />
                ))}
              </div>
            </Card>
          )}
          {handoffs.length > 0 && (
            <Card label={t("room.panel.plan.handoffs")}>
              <div data-room-plan-kind="handoff">
                {handoffs.map((entry) => (
                  <NavRow key={entry.slug} data-room-plan-page={entry.slug} title={entry.title} onClick={() => setSlug(entry.slug)} />
                ))}
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

export function PlanPanelRow({ groupId, onClick }: { groupId: string; onClick: () => void }) {
  const [count, setCount] = useState<string | undefined>();
  useEffect(() => {
    let alive = true;
    void api<PlanSnapshot>(`/api/groups/${groupId}/plan`).then(
      (plan) => { if (alive) setCount(plan.pages.length ? String(plan.pages.length) : undefined); },
      () => { if (alive) setCount(undefined); },
    );
    return () => { alive = false; };
  }, [groupId]);
  return (
    <NavRow
      data-panel-page="plan"
      icon={ClipboardList}
      title={t("room.panel.plan")}
      value={count}
      onClick={onClick}
    />
  );
}
