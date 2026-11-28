import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronDown, ExternalLink, FileText, Loader2, RefreshCw, Search } from "lucide-react";

import { openExternal, type UiPluginConnectorAccount } from "../../sdk/index.ts";
import {
  errorCodeOf,
  listNotionAccounts,
  loadPinnedSelection,
  readNotionPage,
  savePinnedSelection,
  searchNotionPages,
} from "./notion-api.ts";
import {
  normalizeNotionPageId,
  safeNotionExternalUrl,
  type NotionPageContent,
  type NotionPageSummary,
} from "./notion-types.ts";
import { NotionBlockList } from "./NotionBlockRenderer.tsx";

function formatEditedDate(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(ms);
}

function PillButton(props: {
  children: React.ReactNode;
  onClick?: () => void;
  type?: "button" | "submit";
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type={props.type ?? "button"}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      onClick={props.onClick}
      className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card px-3 text-[13px] font-medium text-ink transition-colors hover:bg-ink/[0.06] active:bg-ink/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-default disabled:opacity-50"
    >
      {props.children}
    </button>
  );
}

function AccountSelect(props: {
  accounts: readonly UiPluginConnectorAccount[];
  value: string;
  onChange: (accountId: string) => void;
}) {
  return (
    <div className="relative inline-flex min-w-0">
      <select
        aria-label="Notion account"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        className="h-8 cursor-pointer appearance-none rounded-full border border-hairline bg-inset ps-3 pe-8 text-[13px] font-medium text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        <option value="" disabled>
          Select account…
        </option>
        {props.accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute end-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
    </div>
  );
}

export function App() {
  const [booting, setBooting] = useState(true);
  const [connected, setConnected] = useState(true);
  const [reconnectRequired, setReconnectRequired] = useState(false);

  const [accounts, setAccounts] = useState<UiPluginConnectorAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("");
  const [pinnedPageId, setPinnedPageId] = useState<string | undefined>(undefined);
  const [page, setPage] = useState<NotionPageContent | null>(null);
  const [childHistory, setChildHistory] = useState<string[]>([]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pages, setPages] = useState<NotionPageSummary[]>([]);
  const [pagesLoading, setPagesLoading] = useState(false);
  const [pagesError, setPagesError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);

  const [pageLoading, setPageLoading] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [readError, setReadError] = useState<{ code?: string; message: string } | null>(null);

  const mountedRef = useRef(true);
  const accountRef = useRef(selectedAccountId);
  accountRef.current = selectedAccountId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPages = useCallback(async (opts: { query?: string; accountId?: string } = {}) => {
    const accountId = opts.accountId ?? accountRef.current;
    setPagesLoading(true);
    setPagesError(null);
    try {
      const found = await searchNotionPages({
        accountId: accountId || undefined,
        query: opts.query,
      });
      if (!mountedRef.current) return;
      setPages(found);
    } catch (error) {
      if (!mountedRef.current) return;
      const code = errorCodeOf(error);
      if (code === "not_connected" || code === "reconnect_required") {
        setConnected(false);
        setReconnectRequired(code === "reconnect_required");
      }
      setPagesError(error instanceof Error ? error.message : "Couldn’t load Notion pages.");
    } finally {
      if (mountedRef.current) setPagesLoading(false);
    }
  }, []);

  const loadPage = useCallback(async (pageId: string, accountId?: string) => {
    const targetAccount = accountId ?? accountRef.current;
    setPageLoading(true);
    setReadError(null);
    try {
      const loaded = await readNotionPage({
        pageId,
        accountId: targetAccount || undefined,
      });
      if (!mountedRef.current) return;
      setPage(loaded);
      setPickerOpen(false);
    } catch (error) {
      if (!mountedRef.current) return;
      const code = errorCodeOf(error);
      if (code === "not_connected" || code === "reconnect_required") {
        setConnected(false);
        setReconnectRequired(code === "reconnect_required");
        setPage(null);
      }
      setReadError({
        ...(code ? { code } : {}),
        message: error instanceof Error ? error.message : "Couldn’t load Notion page.",
      });
    } finally {
      if (mountedRef.current) setPageLoading(false);
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setBooting(true);
    setReadError(null);
    try {
      const [acctInfo, saved] = await Promise.all([
        listNotionAccounts(),
        loadPinnedSelection(),
      ]);
      if (!mountedRef.current) return;
      setConnected(acctInfo.connected);
      setReconnectRequired(Boolean(acctInfo.reconnectRequired));
      setAccounts(acctInfo.accounts);

      const resolvedAccount =
        saved?.accountId && acctInfo.accounts.some((a) => a.id === saved.accountId)
          ? saved.accountId
          : acctInfo.accountId;
      setSelectedAccountId(resolvedAccount);

      if (!acctInfo.connected) {
        setBooting(false);
        return;
      }

      if (acctInfo.accounts.length > 1 && !resolvedAccount) {
        setBooting(false);
        return;
      }

      if (saved?.pageId) {
        setPinnedPageId(saved.pageId);
        setBooting(false);
        await loadPage(saved.pageId, resolvedAccount);
      } else {
        setBooting(false);
        setPickerOpen(true);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setBooting(false);
      setReadError({
        code: errorCodeOf(error),
        message: error instanceof Error ? error.message : "Couldn’t initialize Notion plugin.",
      });
    }
  }, [loadPage]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!pickerOpen || !connected) return;
    if (accounts.length > 1 && !selectedAccountId) return;
    if (!searchQuery.trim()) {
      void loadPages({ query: "" });
      return;
    }
    const timer = setTimeout(() => {
      void loadPages({ query: searchQuery });
    }, 220);
    return () => clearTimeout(timer);
  }, [pickerOpen, connected, accounts.length, selectedAccountId, searchQuery, loadPages]);

  const selectAndPinPage = async (rawPageId: string) => {
    const normalized = normalizeNotionPageId(rawPageId);
    if (!normalized) {
      setUrlError("Paste a valid Notion page URL or page ID.");
      return;
    }
    setUrlError(null);
    setSavingSelection(true);
    setReadError(null);
    try {
      const accountId = selectedAccountId || undefined;
      const loaded = await readNotionPage({ pageId: normalized, accountId });
      if (!mountedRef.current) return;
      await savePinnedSelection({ pageId: loaded.id, ...(accountId ? { accountId } : {}) });
      if (!mountedRef.current) return;
      setPage(loaded);
      setPinnedPageId(loaded.id);
      setChildHistory([]);
      setPickerOpen(false);
      setUrlInput("");
    } catch (error) {
      if (!mountedRef.current) return;
      setUrlError(error instanceof Error ? error.message : "Couldn’t open that Notion page.");
    } finally {
      if (mountedRef.current) setSavingSelection(false);
    }
  };

  const handleUrlSubmit = (event: FormEvent) => {
    event.preventDefault();
    void selectAndPinPage(urlInput);
  };

  const handleOpenChildPage = (childPageId: string) => {
    if (page) setChildHistory((prev) => [...prev, page.id]);
    void loadPage(childPageId);
  };

  const handleBackChildPage = () => {
    if (childHistory.length === 0) return;
    const prevId = childHistory[childHistory.length - 1]!;
    setChildHistory((prev) => prev.slice(0, -1));
    void loadPage(prevId);
  };

  const handleAccountChange = (nextAccountId: string) => {
    setSelectedAccountId(nextAccountId);
    if (pickerOpen || !page) {
      void loadPages({ accountId: nextAccountId, query: searchQuery });
    } else {
      void loadPage(page.id, nextAccountId);
    }
  };

  const needsAccountChoice = connected && accounts.length > 1 && !selectedAccountId;
  const showPicker = !booting && connected && !needsAccountChoice && (pickerOpen || (!pageLoading && !page && !readError));

  return (
    <div className="h-full w-full overflow-y-auto px-5 py-4 pb-10">
      <div className="flex w-full flex-col gap-4">
        {!connected && (
          <div role="status" className="mx-auto flex w-full max-w-md flex-col gap-3 rounded-xl border border-hairline bg-card p-5">
            <p className="text-[15px] font-medium text-ink">
              {reconnectRequired ? "Notion needs to be reconnected" : "Notion isn’t connected"}
            </p>
            <p className="text-[13px] leading-[18px] text-ink-secondary">
              Connect or reconnect Notion in Settings → Apps, then check again.
            </p>
            <div className="pt-1">
              <PillButton onClick={() => void bootstrap()}>Check connection</PillButton>
            </div>
          </div>
        )}

        {connected && needsAccountChoice && (
          <div role="status" className="mx-auto flex w-full max-w-md flex-col gap-3 rounded-xl border border-hairline bg-card p-5">
            <h2 className="text-[17px] font-semibold leading-[22px] text-ink">Choose a Notion account</h2>
            <p className="text-[13px] leading-[18px] text-ink-secondary">
              Multiple Notion connections are active.
            </p>
            <AccountSelect accounts={accounts} value={selectedAccountId} onChange={handleAccountChange} />
          </div>
        )}

        {connected && !needsAccountChoice && (booting || (pageLoading && !page && !pickerOpen)) && (
          <div role="status" className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card p-5 text-[13px] text-ink-secondary">
            <Loader2 size={16} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            <span>Loading Notion page…</span>
          </div>
        )}

        {connected && !needsAccountChoice && readError && !pickerOpen && (
          <div role={page ? "status" : "alert"} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-card px-4 py-3 text-[13px] text-ink-secondary">
            <span>{readError.message}</span>
            <div className="flex items-center gap-2">
              {readError.code === "not_found" && (
                <PillButton
                  onClick={() => {
                    setReadError(null);
                    setPickerOpen(true);
                  }}
                >
                  Choose page
                </PillButton>
              )}
              <PillButton onClick={() => (pinnedPageId ? void loadPage(pinnedPageId) : void bootstrap())}>
                Try again
              </PillButton>
            </div>
          </div>
        )}

        {showPicker && (
          <section aria-label="Choose a Notion page" className="mx-auto flex w-full max-w-2xl flex-col gap-4 rounded-xl border border-hairline bg-card p-5">
            <header className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink">
                  Notion page
                </h1>
                <p className="mt-0.5 text-[13px] leading-[18px] text-ink-secondary">
                  Pick a page from your connected Notion workspace to display here.
                </p>
              </div>
              <div className="flex items-center gap-2">
                {accounts.length > 1 && (
                  <AccountSelect accounts={accounts} value={selectedAccountId} onChange={handleAccountChange} />
                )}
                {page && (
                  <PillButton onClick={() => setPickerOpen(false)}>Cancel</PillButton>
                )}
              </div>
            </header>

            <label className="relative flex items-center">
              <Search size={15} aria-hidden="true" className="pointer-events-none absolute start-3 text-ink-tertiary" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search Notion pages…"
                aria-label="Search Notion pages"
                className="h-9 w-full rounded-lg border border-hairline bg-inset ps-9 pe-3 text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              />
            </label>

            {pagesError && (
              <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-inset px-3 py-2 text-[13px] text-ink-secondary">
                <span>{pagesError}</span>
                <button type="button" className="cursor-pointer underline hover:text-ink" onClick={() => void loadPages({ query: searchQuery })}>
                  Try again
                </button>
              </div>
            )}

            <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
              {pagesLoading && pages.length === 0 ? (
                <div role="status" className="flex items-center gap-2 px-2 py-4 text-[13px] text-ink-secondary">
                  <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                  <span>Loading pages…</span>
                </div>
              ) : pages.length === 0 ? (
                <p className="px-2 py-4 text-[13px] text-ink-secondary">
                  {searchQuery.trim()
                    ? "No matching pages found. Make sure the page is shared with your Notion connection, or paste its URL below."
                    : "No pages returned yet. Paste a Notion page URL or ID below."}
                </p>
              ) : (
                pages.map((entry) => {
                  const isCurrent = pinnedPageId === entry.id;
                  const edited = formatEditedDate(entry.lastEditedTime);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      disabled={savingSelection}
                      onClick={() => void selectAndPinPage(entry.id)}
                      className="flex min-h-10 w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-start transition-colors hover:bg-ink/[0.06] active:bg-ink/[0.08] disabled:opacity-60"
                    >
                      <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center text-[15px] text-ink-secondary">
                        {entry.icon ?? <FileText size={16} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-[18px] text-ink">
                        {entry.title}
                      </span>
                      {isCurrent && (
                        <span className="shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-secondary">
                          Current
                        </span>
                      )}
                      {edited && (
                        <span className="shrink-0 text-[12px] leading-[16px] text-ink-tertiary">
                          {edited}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            <form onSubmit={handleUrlSubmit} className="flex flex-col gap-2 border-t border-hairline pt-4">
              <label htmlFor="notion-url-input" className="text-[12px] font-medium leading-[16px] text-ink-secondary">
                Or paste a Notion page URL or ID
              </label>
              <div className="flex gap-2">
                <input
                  id="notion-url-input"
                  type="text"
                  value={urlInput}
                  onChange={(event) => {
                    setUrlInput(event.target.value);
                    if (urlError) setUrlError(null);
                  }}
                  placeholder="https://www.notion.so/..."
                  className="h-9 min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-3 text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                />
                <PillButton type="submit" disabled={savingSelection || !urlInput.trim()}>
                  {savingSelection ? "Opening…" : "Open"}
                </PillButton>
              </div>
              {urlError && (
                <p role="alert" className="text-[12px] leading-[16px] text-danger">
                  {urlError}
                </p>
              )}
            </form>
          </section>
        )}

        {connected && !needsAccountChoice && !showPicker && page && (
          <article aria-label={page.title} className="flex flex-col gap-4">
            <header className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                {childHistory.length > 0 && (
                  <button
                    type="button"
                    aria-label="Back to previous Notion page"
                    onClick={handleBackChildPage}
                    className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink"
                  >
                    <ArrowLeft size={15} />
                  </button>
                )}
                {page.icon && (
                  <span aria-hidden="true" className="shrink-0 text-[20px]">
                    {page.icon}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <h1 className="truncate text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink" title={page.title}>
                    {page.title}
                  </h1>
                  {formatEditedDate(page.lastEditedTime) && (
                    <p className="text-[12px] leading-[16px] text-ink-tertiary">
                      Edited {formatEditedDate(page.lastEditedTime)}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {accounts.length > 1 && (
                  <AccountSelect accounts={accounts} value={selectedAccountId} onChange={handleAccountChange} />
                )}
                {safeNotionExternalUrl(page.url) && (
                  <PillButton
                    onClick={() => {
                      const safeUrl = safeNotionExternalUrl(page.url);
                      if (safeUrl) void openExternal(safeUrl);
                    }}
                  >
                    <span>Open in Notion</span>
                    <ExternalLink size={13} aria-hidden="true" />
                  </PillButton>
                )}
                <PillButton
                  ariaLabel="Refresh Notion page"
                  disabled={pageLoading}
                  onClick={() => void loadPage(page.id)}
                >
                  <RefreshCw size={13} aria-hidden="true" className={pageLoading ? "animate-spin motion-reduce:animate-none" : undefined} />
                  <span>Refresh</span>
                </PillButton>
                <PillButton
                  onClick={() => {
                    setReadError(null);
                    setPickerOpen(true);
                  }}
                >
                  Change page
                </PillButton>
              </div>
            </header>

            <div className="rounded-xl border border-hairline bg-card p-6">
              {page.blocks.length === 0 ? (
                <p className="text-[13px] leading-[18px] text-ink-secondary">
                  This Notion page has no content yet.
                </p>
              ) : (
                <NotionBlockList blocks={page.blocks} onOpenChildPage={handleOpenChildPage} />
              )}
              {page.truncated && (
                <p className="mt-4 border-t border-hairline pt-3 text-[12px] leading-[16px] text-ink-tertiary">
                  Showing the first part of this page. Open in Notion to view everything.
                </p>
              )}
            </div>
          </article>
        )}
      </div>
    </div>
  );
}
