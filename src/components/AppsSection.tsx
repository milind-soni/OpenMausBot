// One section of the Apps page (PluginsPanel.tsx): its title, a note beside it, View all, and its apps in a grid.
export function AppsSection({ id, hidden, gridRef, title, note, viewAll, after, children }: {
  id: string;
  hidden?: boolean;
  gridRef?: React.Ref<HTMLDivElement>;
  title: string;
  note?: string;
  viewAll?: { label: string; onClick: () => void };
  after?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section hidden={hidden} aria-labelledby={id} data-apps-section={id}>
      <div className="mb-1.5 flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-2">
        <h3 id={id} className="min-w-0 text-[14px] font-semibold leading-5 text-ink">
          {title}
          {note && <span className="ms-2 text-[12px] font-normal text-ink-secondary">{note}</span>}
        </h3>
        {viewAll && (
          <button
            type="button"
            onClick={viewAll.onClick}
            className="shrink-0 rounded-full px-2 text-[13px] font-medium leading-5 text-ink-secondary transition-colors hover:text-ink"
          >
            {viewAll.label}
          </button>
        )}
      </div>
      <div ref={gridRef} className="grid grid-cols-1 items-start gap-x-6 gap-y-1 @xl:grid-cols-2">{children}</div>
      {after}
    </section>
  );
}
