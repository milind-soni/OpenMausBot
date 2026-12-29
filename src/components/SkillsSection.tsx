// Security: local browse only, with no registry and no network fetch, so an import is exactly the bytes pasted here.
import { Pencil, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { intlLocale, t } from "@/lib/i18n";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { useAdvancedMode } from "@/lib/interface-mode";
import { sameItems, useStoreSelector } from "@/state/store-select";
import { Card, Switch } from "./SettingsPrimitives";
import { isSkillName } from "../../shared/skill-md";
import { Layer } from "./Layer";
import { Select } from "./Select";
import { serverFetch } from "@/lib/relay-server";
import { SKILL_FILE_ACCEPT, skillFilesOf } from "@/lib/skill-files";
import { joinSkillScanWarnings } from "@/lib/skill-scan-warning";
import type { SkillsLibrarySkillUsageWire } from "../../shared/skill-usage";
import { SkillUsageLine } from "./SkillUsageLine";

export function filterLibrarySkills(
  skills: readonly SkillsLibrarySkillUsageWire[],
  query: string,
  tag: string | null,
): SkillsLibrarySkillUsageWire[] {
  const q = query.trim().toLowerCase();
  return skills.filter((skill) => {
    if (tag && !skill.tags.includes(tag)) return false;
    if (!q) return true;
    return [skill.name, skill.description, skill.source].some((part) => part.toLowerCase().includes(q));
  });
}

export function unassignedBots(
  skill: SkillsLibrarySkillUsageWire,
  bots: readonly { id: string; name: string }[],
): { id: string; name: string }[] {
  return bots.filter((bot) => !skill.assignedBots.some((assigned) => assigned.id === bot.id));
}

export function LibrarySkillMeta({ skill, botName }: { skill: SkillsLibrarySkillUsageWire; botName?: string }) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
      <span className="truncate" title={skill.source}>{t("skills.source", { source: skill.source })}</span>
      <span>{skill.version ? t("skills.library.version", { version: skill.version }) : t("skills.library.noVersion")}</span>
      <span>{t("skills.library.importedAt", { date: new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(skill.importedAt)) })}</span>
      <SkillUsageLine usage={skill.usage} botName={botName} />
      {skill.tags.map((tag) => (
        <span key={tag} className="rounded bg-control px-1.5 py-0.5 font-mono">{tag}</span>
      ))}
    </div>
  );
}

export function SkillsSection() {
  const [skills, setSkills] = useState<SkillsLibrarySkillUsageWire[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [viewing, setViewing] = useState<{ skill: SkillsLibrarySkillUsageWire; text: string; review: boolean } | null>(null);
  const [working, setWorking] = useState("");
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState("");
  const [renaming, setRenaming] = useState<SkillsLibrarySkillUsageWire | null>(null);
  const [renameError, setRenameError] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameFocus, setRenameFocus] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const renameButtons = useRef(new Map<string, HTMLButtonElement>());
  const busy = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const advanced = useAdvancedMode();

  const bots = useStoreSelector((state) => state.bots.filter((bot) => !bot.hidden), sameItems);
  const departments = useStoreSelector((state) => state.sections ?? [], sameItems);
  const tags = useMemo(
    () => [...new Set(skills.flatMap((skill) => skill.tags))].sort((a, b) => a.localeCompare(b)),
    [skills],
  );
  const visible = filterLibrarySkills(skills, query, activeTag);

  useEffect(() => {
    if (!renameFocus) return;
    const target = renameButtons.current.get(renameFocus) ?? searchRef.current;
    setRenameFocus(null);
    target?.focus();
  }, [renameFocus, skills]);

  const refresh = async (cancelled?: () => boolean) => {
    try {
      const response = await serverFetch("/api/skills-library");
      const body = (await response.json()) as { skills?: SkillsLibrarySkillUsageWire[]; error?: string };
      if (!response.ok) throw new Error(body.error ?? t("skills.library.loadError"));
      if (cancelled?.()) return;
      setSkills(body.skills ?? []);
      setError("");
    } catch (cause) {
      if (!cancelled?.()) setError(cause instanceof Error ? cause.message : t("skills.library.loadError"));
    } finally {
      if (!cancelled?.()) setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void refresh(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, []);

  /** One change at a time: a second click while one is in flight is dropped, and the list is reloaded after each. */
  const mutate = async (label: string, fallback: string, action: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(label);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      busy.current = false;
      setWorking("");
    }
  };

  const send = async (path: string, method: string, fallback: string, body?: unknown) => {
    const response = await serverFetch(path, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const parsed = (await response.json()) as { error?: string; departments?: string[] };
    if (!response.ok) throw new Error(parsed.error ?? fallback);
    return parsed;
  };

  const assign = (skill: SkillsLibrarySkillUsageWire, botId: string) =>
    mutate(`${skill.name}:${botId}`, t("skills.error.assignments"), async () => {
      // Read the complete current list while mutations are serialized, so a second row never overwrites an earlier
      // assignment. Only the bot's own assignments: a skill it has from every bot or its department must not become one.
      const listing = await serverFetch(`/api/bots/${encodeURIComponent(botId)}/skills`);
      const listed = (await listing.json()) as {
        assignedSkills?: string[]; skills?: { name: string; origin?: string }[]; library?: { name: string }[]; error?: string;
      };
      if (!listing.ok) throw new Error(listed.error ?? t("skills.library.loadError"));
      // A retired library skill can linger in the bot's assignments; the library would refuse the whole list for it. The
      // bot's listing hides a library skill that one of its private skills shadows, so the library's own list decides.
      const library = await serverFetch("/api/skills-library");
      const inventory = (await library.json()) as { skills?: { name: string }[]; error?: string };
      if (!library.ok) throw new Error(inventory.error ?? t("skills.library.loadError"));
      const live = new Set([...(inventory.skills ?? []), ...(listed.library ?? []), ...(listed.skills ?? []).filter((one) => one.origin === "library")].map((one) => one.name));
      const skills = [...new Set([...(listed.assignedSkills ?? []).filter((name) => live.has(name)), skill.name])];
      await send(`/api/bots/${encodeURIComponent(botId)}/skills-library`, "PUT", t("skills.error.assignments"), { skills });
    });

  /** Takes the skill from this bot however it has it: an assignment is dropped, and a skill from every bot or its
   * department is switched off for this bot alone. */
  const unassign = (skill: SkillsLibrarySkillUsageWire, botId: string) =>
    mutate(`${skill.name}:${botId}`, t("skills.error.assignments"), async () => {
      await send(`/api/bots/${encodeURIComponent(botId)}/skills-library/${encodeURIComponent(skill.name)}`, "DELETE", t("skills.error.assignments"));
    });

  const patchSkill = (skill: SkillsLibrarySkillUsageWire, change: { enabled: boolean } | { everyBot: boolean }, after?: () => void) =>
    mutate(skill.name, t("skills.error.update"), async () => {
      await send(`/api/skills-library/${encodeURIComponent(skill.name)}`, "PATCH", t("skills.error.update"), change);
      after?.();
    });

  const toggle = async (skill: SkillsLibrarySkillUsageWire, reviewed = false) => {
    if (busy.current) return;
    if (!skill.enabled && !reviewed) return view(skill, true);
    await patchSkill(skill, { enabled: !skill.enabled }, reviewed ? () => setViewing(null) : undefined);
  };

  /** The saved departments are kept from the PATCH's own answer, so a reload that fails after it never leaves the row
   * showing the old ones for the next edit to be built on. */
  const setDepartments = (skill: SkillsLibrarySkillUsageWire, departments: string[]) =>
    mutate(skill.name, t("skills.error.update"), async () => {
      const saved = await send(`/api/skills-library/${encodeURIComponent(skill.name)}`, "PATCH", t("skills.error.update"), { departments });
      const confirmed = saved.departments ?? departments;
      setSkills((current) => current.map((one) => (one.name === skill.name ? { ...one, departments: confirmed } : one)));
    });

  const toggleEveryBot = (skill: SkillsLibrarySkillUsageWire) => patchSkill(skill, { everyBot: !skill.everyBot });

  const view = async (skill: SkillsLibrarySkillUsageWire, review = false) => {
    setError("");
    try {
      const response = await serverFetch(`/api/skills-library/${encodeURIComponent(skill.name)}`);
      const body = (await response.json()) as { text?: string; error?: string };
      if (!response.ok) throw new Error(body.error ?? t("skills.error.load"));
      if (!body.text) throw new Error(t("skills.error.contentsImport"));
      setViewing({ skill, text: body.text, review });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("skills.error.load"));
    }
  };

  const importOne = async (text: string): Promise<string> => {
    const response = await serverFetch("/api/skills-library", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await response.json()) as { skill?: { name: string }; error?: string };
    if (!response.ok) throw new Error(body.error ?? t("skills.error.import"));
    return body.skill?.name ?? "";
  };

  const importSkill = async () => {
    const text = importText.trim();
    if (!text) return;
    setImporting(true);
    setError("");
    setImportMessage("");
    try {
      const name = await importOne(text);
      setImportMessage(t("skills.library.imported", { name }));
      setImportText("");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setImporting(false);
    }
  };

  /** Each chosen SKILL.md goes through the same local import as a paste: no URL is read, and the bytes are the file's. */
  const importFiles = async (list: FileList | null) => {
    const files = skillFilesOf(list);
    if (!files.length) return;
    setImporting(true);
    setError("");
    setImportMessage("");
    const failed: Array<{ name: string; reason: string }> = [];
    let imported = 0;
    try {
      for (const file of files) {
        try {
          await importOne((await file.text()).trim());
          imported++;
        } catch (cause) {
          failed.push({ name: file.name, reason: cause instanceof Error ? cause.message : t("skills.error.import") });
        }
      }
      if (imported) {
        setImportMessage(imported === 1 ? t("skills.library.importFileDone") : t("skills.library.importFilesDone", { count: imported }));
        await refresh();
      }
      if (failed.length) {
        const named = failed.slice(0, 3).map((file) => `${file.name} (${file.reason})`).join(", ") + (failed.length > 3 ? "…" : "");
        setError(failed.length === 1 ? t("skills.library.importFileFailed", { names: named }) : t("skills.library.importFilesFailed", { count: failed.length, names: named }));
      }
    } finally {
      setImporting(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const renameSkill = async (skill: SkillsLibrarySkillUsageWire, nextName: string) => {
    if (busy.current) return;
    busy.current = true;
    setRenameBusy(true);
    setRenameError("");
    try {
      // The PATCH compares the hash of the SKILL.md the person read, so read it now rather than trusting the list.
      const current = await serverFetch(`/api/skills-library/${encodeURIComponent(skill.name)}`);
      const currentBody = (await current.json()) as { text?: string; error?: string };
      if (!current.ok || typeof currentBody.text !== "string") {
        setRenameError(t("skills.library.renameStale"));
        await refresh();
        return;
      }
      const sha256 = await sha256Hex(currentBody.text);
      const response = await serverFetch(`/api/skills-library/${encodeURIComponent(skill.name)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rename: nextName, sha256 }),
      });
      const body = (await response.json()) as { error?: string };
      if (response.status === 409) {
        setRenameError(t("skills.library.renameStale"));
        await refresh();
        return;
      }
      if (!response.ok) {
        setRenameError(
          response.status === 422 && /already in the library|already exists|folder named/i.test(body.error ?? "")
            ? t("skills.library.renameCollision", { name: nextName })
            : body.error ?? t("skills.error.rename"),
        );
        if (response.status === 422) await refresh();
        return;
      }
      setRenaming(null);
      await refresh();
      setRenameFocus(nextName);
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : t("skills.error.rename"));
    } finally {
      busy.current = false;
      setRenameBusy(false);
    }
  };

  const inputClass =
    "w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none";

  return (
    <div className="flex flex-col gap-4">
      <Card title={t("skills.library.title")} subtitle={t("skills.library.subtitle")}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Search size={15} className="shrink-0 text-ink-secondary" />
            <input
              ref={searchRef}
              className={inputClass}
              placeholder={t("skills.library.searchPlaceholder")}
              aria-label={t("skills.library.searchPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTag(null)}
                className={
                  activeTag === null
                    ? "rounded-full bg-control px-2.5 py-1 text-[12px] font-medium text-ink"
                    : "rounded-full px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-control/50 hover:text-ink"
                }
              >
                {t("skills.library.allTags")}
              </button>
              {tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setActiveTag(activeTag === tag ? null : tag)}
                  className={
                    activeTag === tag
                      ? "rounded-full bg-control px-2.5 py-1 font-mono text-[12px] font-medium text-ink"
                      : "rounded-full px-2.5 py-1 font-mono text-[12px] text-ink-secondary hover:bg-control/50 hover:text-ink"
                  }
                >
                  {tag}
                </button>
              ))}
            </div>
          )}

          {loading ? (
            <div className="text-[12px] text-ink-secondary">{t("skills.library.loading")}</div>
          ) : visible.length === 0 ? (
            <div className="rounded-lg bg-inset px-3 py-2 text-[12px] text-ink-secondary">
              {skills.length === 0 ? t("skills.library.empty") : t("skills.library.noMatches")}
            </div>
          ) : (
            <div className="divide-y divide-hairline/40 overflow-hidden rounded-lg border border-hairline/40">
              {visible.map((skill) => (
                <div key={skill.name} className="px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => void view(skill)} className="min-w-0 flex-1 text-left" aria-label={t("skills.library.view", { skill: skill.name })}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-[13px] text-ink">{skill.name}</span>
                        {!skill.enabled && (
                          <span className="shrink-0 rounded bg-warning/10 px-1.5 py-px text-[10px] font-medium text-warning">
                            {t("skills.library.pendingBadge")}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[12px] text-ink-secondary">{skill.description}</div>
                    </button>
                    <button
                      ref={(node) => {
                        if (node) renameButtons.current.set(skill.name, node);
                        else renameButtons.current.delete(skill.name);
                      }}
                      type="button"
                      aria-label={t("skills.library.renameNamed", { skill: skill.name })}
                      disabled={Boolean(working || importing)}
                      onClick={() => {
                        setRenameError("");
                        setRenaming(skill);
                      }}
                      className="ui-button ui-button-sm shrink-0"
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {t("skills.library.rename")}
                    </button>
                    <Switch
                      checked={skill.enabled}
                      aria-label={skill.enabled ? t("skills.library.disable", { skill: skill.name }) : t("skills.library.enable", { skill: skill.name })}
                      disabled={Boolean(working || importing)}
                      onClick={() => void toggle(skill)}
                    />
                  </div>
                  <LibrarySkillMeta skill={skill} botName={bots.find((bot) => bot.id === skill.usage?.lastBotId)?.name} />
                  <div className="mt-2 flex items-center justify-between gap-3 rounded-lg bg-inset px-2.5 py-2">
                    <div>
                      <div className="text-[12px] font-medium text-ink">{t("skills.library.everyBot")}</div>
                      <div className="text-[12px] text-ink-secondary">{t("skills.library.everyBotHint")}</div>
                    </div>
                    <Switch
                      checked={skill.everyBot}
                      aria-label={t("skills.library.everyBot")}
                      disabled={Boolean(working || importing)}
                      onClick={() => void toggleEveryBot(skill)}
                    />
                  </div>
                  {departments.length > 0 && (
                    <DepartmentsRow
                      skill={skill}
                      departments={departments}
                      disabled={Boolean(working || importing)}
                      onChange={(next) => void setDepartments(skill, next)}
                    />
                  )}
                  {!skill.enabled && (skill.everyBot || (skill.departments?.length ?? 0) > 0 || skill.assignedBots.length > 0) && (
                    <div data-library-disabled-assigned="" className="mt-1.5 rounded-lg bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning">
                      {t("skills.library.disabledAssignedNotice")}
                    </div>
                  )}
                  {skill.warnings.length > 0 && (
                    <div className="mt-1 text-[11px] text-warning">{joinSkillScanWarnings(skill.warnings)}</div>
                  )}
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-secondary">
                    {skill.assignedBots.length === 0 ? (
                      <span>{t("skills.library.notAssigned")}</span>
                    ) : (
                      skill.assignedBots.map((bot) => (
                        <span key={bot.id} className="flex items-center gap-1 rounded-full bg-control px-2 py-0.5">
                          <span className="max-w-40 truncate">{bot.name}</span>
                          <button
                            type="button"
                            aria-label={t("skills.library.removeAssignment", { bot: bot.name })}
                            title={t("skills.library.removeAssignment", { bot: bot.name })}
                            disabled={Boolean(working || importing)}
                            onClick={() => void unassign(skill, bot.id)}
                            className="flex size-5 items-center justify-center rounded-full text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40 touch:size-6"
                          >
                            <X size={12} />
                          </button>
                        </span>
                      ))
                    )}
                  </div>
                  {unassignedBots(skill, bots).length > 0 && (
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <Select
                        size="sm"
                        aria-label={`${t("skills.library.assignLabel")}: ${skill.name}`}
                        value=""
                        disabled={Boolean(working || importing)}
                        onChange={(e) => {
                          if (e.target.value) void assign(skill, e.target.value);
                        }}
                        className="max-w-45"
                      >
                        <option value="">{t("skills.library.assignPickBot")}</option>
                        {unassignedBots(skill, bots).map((bot) => (
                          <option key={bot.id} value={bot.id}>{bot.name}</option>
                        ))}
                      </Select>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
        </div>
      </Card>

      <Card title={t("skills.library.importTitle")} subtitle={t("skills.library.importHint")}>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void importSkill();
          }}
        >
          <textarea
            className={`${inputClass} min-h-32 font-mono text-[12px]`}
            placeholder={t("skills.library.importPlaceholder")}
            aria-label={t("skills.library.importTitle")}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
          />
          <div className="flex items-center justify-between gap-2">
            {importMessage ? <div className="text-[12px] text-ink-secondary">{importMessage}</div> : <span />}
            <div className="flex shrink-0 items-center gap-2">
              {advanced && <input
                ref={fileInput}
                type="file"
                accept={SKILL_FILE_ACCEPT}
                multiple
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(e) => void importFiles(e.target.files)}
              />}
              {advanced && <button type="button" onClick={() => fileInput.current?.click()} disabled={importing || Boolean(working)} className="ui-button ui-button-md">
                {t("skills.library.importFiles")}
              </button>}
              <button
                type="submit"
                disabled={importing || Boolean(working) || !importText.trim()}
                className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                {importing ? t("skills.library.importing") : t("skills.library.importButton")}
              </button>
            </div>
          </div>
        </form>
      </Card>

      {viewing && <Layer modal><SkillSourceDialog viewing={viewing} error={error} working={Boolean(working)} onClose={() => { if (!working) setViewing(null); }} onEnable={() => void toggle(viewing.skill, true)} /></Layer>}
      {renaming && (
        <Layer modal>
          <RenameSkillDialog
            skill={renaming}
            error={renameError}
            busy={renameBusy}
            onClose={() => { if (!renameBusy) setRenaming(null); }}
            onSubmit={(name) => void renameSkill(renaming, name)}
          />
        </Layer>
      )}
    </div>
  );
}

export function DepartmentsRow({ skill, departments, disabled, onChange }: {
  skill: SkillsLibrarySkillUsageWire;
  departments: readonly string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const given = skill.departments ?? [];
  const addable = departments.filter((name) => !given.includes(name));
  return (
    <div className="mt-2 rounded-lg bg-inset px-2.5 py-2">
      <div className="text-[12px] font-medium text-ink">{t("skills.library.departments")}</div>
      <div className="text-[12px] text-ink-secondary">{t("skills.library.departmentsHint")}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-secondary">
        {given.map((name) => (
          <span key={name} className="flex items-center gap-1 rounded-full bg-control px-2 py-0.5">
            <span className="max-w-40 truncate">{name}</span>
            <button
              type="button"
              aria-label={t("skills.library.removeDepartment", { department: name })}
              title={t("skills.library.removeDepartment", { department: name })}
              disabled={disabled}
              onClick={() => onChange(given.filter((one) => one !== name))}
              className="flex size-5 items-center justify-center rounded-full text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40 touch:size-6"
            >
              <X size={12} />
            </button>
          </span>
        ))}
        {addable.length > 0 && (
          <Select
            size="sm"
            aria-label={`${t("skills.library.addDepartment")}: ${skill.name}`}
            value=""
            disabled={disabled}
            onChange={(e) => {
              if (e.target.value) onChange([...given, e.target.value]);
            }}
            className="max-w-45"
          >
            <option value="">{t("skills.library.addDepartment")}</option>
            {addable.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </Select>
        )}
      </div>
    </div>
  );
}

async function sha256Hex(text: string): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error(t("skills.error.rename"));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function RenameSkillDialog({ skill, error, busy, onClose, onSubmit }: {
  skill: SkillsLibrarySkillUsageWire;
  error: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(skill.name);
  useModalDialog(dialogRef, onClose);
  useEffect(() => inputRef.current?.focus(), []);
  const nextName = name.trim();
  const same = nextName === skill.name;
  const valid = isSkillName(nextName);
  const problem = nextName !== "" && !same && !valid ? t("skills.library.renameInvalid") : "";
  return (
    <div
      className="ui-scrim fixed inset-0 z-[90] flex items-center justify-center p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="skills-library-rename-title"
        className="ui-modal flex w-full max-w-sm flex-col p-5"
      >
        <h2 id="skills-library-rename-title" className="text-[17px] font-semibold text-ink">
          {t("skills.library.renameTitle", { skill: skill.name })}
        </h2>
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && valid && !same) onSubmit(nextName);
          }}
        >
          <label htmlFor="skills-library-rename-input" className="text-[13px] text-ink-secondary">
            {t("skills.library.renameLabel")}
          </label>
          <input
            ref={inputRef}
            id="skills-library-rename-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? "skills-library-rename-problem" : undefined}
            className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[14px] text-ink focus:outline-none"
          />
          {problem && <div id="skills-library-rename-problem" className="text-[12px] text-danger">{problem}</div>}
          {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={onClose} className="ui-button">
              {t("common.cancel")}
            </button>
            <button type="submit" disabled={busy || same || !valid} className="ui-button ui-button-primary">
              {busy ? t("skills.library.renaming") : t("skills.library.rename")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SkillSourceDialog({ viewing, error, working, onClose, onEnable }: {
  viewing: { skill: SkillsLibrarySkillUsageWire; text: string; review: boolean };
  error: string;
  working: boolean;
  onClose: () => void;
  onEnable: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, onClose);
  return (
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby="skills-library-view-title"
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/45 p-6"
        >
          <div className="flex max-h-[min(760px,90vh)] w-full max-w-2xl flex-col rounded-2xl bg-card p-5 shadow-2xl">
            <div className="flex items-center justify-between gap-3">
              <div id="skills-library-view-title" className="text-[16px] font-semibold text-ink">{viewing.review ? t("skills.reviewTitle", { name: viewing.skill.name }) : viewing.skill.name}</div>
              <button
                type="button"
                disabled={working}
                onClick={onClose}
                className="rounded-md px-2 py-1 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
              >
                {t("skills.library.close")}
              </button>
            </div>
            {viewing.review && <LibrarySkillMeta skill={viewing.skill} />}
            {viewing.skill.warnings.length > 0 && <div className="mt-2 text-[12px] text-warning">{joinSkillScanWarnings(viewing.skill.warnings)}</div>}
            <pre
              tabIndex={0}
              aria-label={`${t("skills.library.view", { skill: viewing.skill.name })}`}
              className="mt-3 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-inset p-3 font-mono text-[12px] leading-relaxed text-ink"
            >
              {viewing.text}
            </pre>
            {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
            {viewing.review && <button type="button" disabled={working} onClick={onEnable} className="mt-4 self-end rounded-lg bg-accent px-4 py-2 text-[13px] font-semibold text-white disabled:opacity-40">{t("skills.enableReviewed")}</button>}
          </div>
        </div>
  );
}
