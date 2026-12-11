import { ChevronRight, Cloud, Folder, FolderOpen, FolderPlus, HardDrive, Laptop, Layers, Server, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import type { ComputerSkillLocation, LinkedSkillFolder, SkillDeviceKind, WorkspaceSkillsSnapshot } from "../../../shared/workspace-skills";
import { BotAvatar } from "../Avatar";
import {
  BOT_DRAG_MIME,
  directCountForLocation,
  sameLocation,
  SKILL_DRAG_MIME,
  type FinderBaseLocation,
  type FinderLocation,
} from "./finder-model";

function DeviceIcon({ kind }: { kind: SkillDeviceKind }) {
  switch (kind) {
    case "cloud":
      return <Cloud size={14} className="text-accent-text" aria-hidden="true" />;
    case "local":
      return <Laptop size={14} className="text-ink-secondary" aria-hidden="true" />;
    case "vps":
      return <Server size={14} className="text-ink-secondary" aria-hidden="true" />;
  }
}

function StatusDot({ status }: { status: "online" | "asleep" | "offline" | "unknown" }) {
  if (status === "unknown") return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "online" ? "bg-success" : status === "asleep" ? "bg-warning" : "bg-ink-tertiary/50",
      )}
    />
  );
}

function SidebarSection({
  title,
  defaultOpen = true,
  children,
  dropTarget,
  onDrop,
}: {
  title: string;
  defaultOpen?: boolean;
  children: ReactNode;
  dropTarget?: boolean;
  onDrop?: (e: DragEvent) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [over, setOver] = useState(false);

  return (
    <div
      className={cn("flex flex-col gap-0.5 rounded-md transition-colors motion-reduce:transition-none", over && "bg-accent/10 ring-1 ring-accent")}
      onDragOver={dropTarget ? (e) => {
        if (!e.dataTransfer.types.includes(BOT_DRAG_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      } : undefined}
      onDragLeave={dropTarget ? () => setOver(false) : undefined}
      onDrop={dropTarget ? (e) => {
        if (!e.dataTransfer.types.includes(BOT_DRAG_MIME)) return;
        e.preventDefault();
        setOver(false);
        onDrop?.(e);
      } : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex h-6 items-center justify-between px-2 text-start text-[11px] font-semibold tracking-[-0.01em] text-ink-tertiary hover:text-ink-secondary"
      >
        <span>{title}</span>
        <ChevronRight
          size={11}
          aria-hidden="true"
          className={cn(
            "opacity-0 transition-all group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      {open && children}
    </div>
  );
}

function FinderSidebarRow({
  active,
  label,
  count,
  icon,
  indent = false,
  expandable = false,
  expanded = false,
  draggable = false,
  dropTarget = false,
  acceptsBot = false,
  onToggleExpand,
  onSpringOpen,
  onClick,
  onDragStart,
  onDrop,
  trailing,
  testId,
}: {
  active: boolean;
  label: string;
  count?: number;
  icon: ReactNode;
  indent?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  draggable?: boolean;
  dropTarget?: boolean;
  acceptsBot?: boolean;
  onToggleExpand?: () => void;
  onSpringOpen?: () => void;
  onClick: () => void;
  onDragStart?: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;
  trailing?: ReactNode;
  testId: string;
}) {
  const [over, setOver] = useState(false);
  const springTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSpring = () => {
    if (springTimerRef.current) {
      clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
  };

  useEffect(() => clearSpring, []);

  const canAcceptDrag = (e: DragEvent): boolean => {
    if (!dropTarget) return false;
    const types = Array.from(e.dataTransfer.types ?? []);
    if (types.includes(BOT_DRAG_MIME)) return acceptsBot;
    if (types.length === 0) return true;
    return types.includes(SKILL_DRAG_MIME) || types.includes("Files");
  };

  return (
    <div
      draggable={draggable}
      onDragStart={onDragStart}
      className={cn(
        "group relative flex h-7 items-center rounded-[6px] transition-colors motion-reduce:transition-none",
        indent && "ps-4",
        active && !over && "bg-raised",
        !active && !over && "hover:bg-ink/[0.05]",
        over && "bg-accent/18 ring-2 ring-inset ring-accent",
      )}
      onDragOver={dropTarget ? (e) => {
        if (!canAcceptDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = e.dataTransfer.types.includes(BOT_DRAG_MIME) ? "move" : (e.altKey ? "copy" : "move");
        setOver(true);
        if (expandable && !expanded && onSpringOpen && !springTimerRef.current) {
          springTimerRef.current = setTimeout(() => {
            springTimerRef.current = null;
            onSpringOpen();
          }, 450);
        }
      } : undefined}
      onDragLeave={dropTarget ? (e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        clearSpring();
        setOver(false);
      } : undefined}
      onDrop={dropTarget ? (e) => {
        clearSpring();
        setOver(false);
        e.preventDefault();
        e.stopPropagation();
        onDrop?.(e);
      } : undefined}
    >
      {expandable ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={label}
          onClick={(e) => { e.stopPropagation(); onToggleExpand?.(); }}
          className="ms-0.5 flex size-4 shrink-0 items-center justify-center rounded text-ink-tertiary hover:text-ink"
        >
          <ChevronRight size={11} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
        </button>
      ) : (
        <span className={cn("shrink-0", indent ? "w-1" : "w-4.5")} aria-hidden="true" />
      )}
      <button
        type="button"
        data-finder-nav={testId}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
        className={cn(
          "flex h-full min-w-0 flex-1 items-center gap-2 pe-2 ps-1 text-start text-[13px] leading-[18px] tracking-[-0.01em]",
          active ? "font-medium text-ink" : "font-normal text-ink",
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && count > 0 && (
          <span className="shrink-0 text-[11px] tabular-nums text-ink-tertiary">{count}</span>
        )}
      </button>
      {trailing}
    </div>
  );
}

export function FinderSidebar({
  location,
  snapshot,
  departments,
  bots,
  onNavigate,
  onDropOnLocation,
  onDropBotOnDepartment,
  onLinkFolder,
  onUnlinkFolder,
}: {
  location: FinderLocation;
  snapshot: WorkspaceSkillsSnapshot;
  departments: readonly string[];
  bots: readonly Bot[];
  onNavigate: (loc: FinderBaseLocation) => void;
  onDropOnLocation: (target: FinderBaseLocation, e: DragEvent) => void;
  onDropBotOnDepartment: (botId: string, department: string) => void;
  onLinkFolder: () => void;
  onUnlinkFolder: (folder: LinkedSkillFolder) => void;
}) {
  const [collapsedDepts, setCollapsedDepts] = useState<Set<string>>(() => new Set());

  const toggleDept = (dept: string) => {
    setCollapsedDepts((prev) => {
      const next = new Set(prev);
      if (next.has(dept)) next.delete(dept);
      else next.add(dept);
      return next;
    });
  };

  const openDept = (dept: string) => {
    setCollapsedDepts((prev) => {
      if (!prev.has(dept)) return prev;
      const next = new Set(prev);
      next.delete(dept);
      return next;
    });
  };

  const baseLoc = location.kind === "skill" ? location.parent : location;
  const visibleBots = bots.filter((b) => !b.hidden);
  const deptSet = new Set(departments);
  const unassignedBots = visibleBots.filter((b) => !b.section || !deptSet.has(b.section));
  const activeComputer = snapshot.computerLocations.filter((c: ComputerSkillLocation) => c.exists || c.count > 0);
  const allBotsCount = directCountForLocation({ kind: "all-bots" }, snapshot, visibleBots);

  const handleBotDragStart = (bot: Bot, e: DragEvent) => {
    e.dataTransfer.setData(BOT_DRAG_MIME, JSON.stringify({ botId: bot.id, fromSection: bot.section ?? "" }));
    e.dataTransfer.effectAllowed = "move";
  };

  const handleDepartmentDrop = (department: string, e: DragEvent) => {
    const rawBot = e.dataTransfer.getData(BOT_DRAG_MIME);
    if (rawBot) {
      try {
        const parsed = JSON.parse(rawBot) as { botId: string };
        if (parsed.botId) onDropBotOnDepartment(parsed.botId, department);
      } catch {}
      return;
    }
    onDropOnLocation({ kind: "department", department }, e);
  };

  const handleUnassignBotDrop = (e: DragEvent) => {
    const rawBot = e.dataTransfer.getData(BOT_DRAG_MIME);
    if (!rawBot) return;
    try {
      const parsed = JSON.parse(rawBot) as { botId: string };
      if (parsed.botId) onDropBotOnDepartment(parsed.botId, "");
    } catch {}
  };

  return (
    <aside
      aria-label={t("skillsFinder.sidebarAria")}
      className="flex w-[216px] shrink-0 flex-col gap-4 overflow-y-auto border-e border-edge bg-panel px-2.5 py-3 max-md:hidden"
    >
      <SidebarSection title={t("skillsFinder.group.workspace")}>
        <FinderSidebarRow
          testId="all-bots"
          active={sameLocation(baseLoc, { kind: "all-bots" })}
          label={t("skillsFinder.allBots")}
          count={allBotsCount}
          icon={<Sparkles size={14} className="text-accent-text" aria-hidden="true" />}
          dropTarget
          onClick={() => onNavigate({ kind: "all-bots" })}
          onDrop={(e) => onDropOnLocation({ kind: "all-bots" }, e)}
        />
        <FinderSidebarRow
          testId="root"
          active={sameLocation(baseLoc, { kind: "root" })}
          label={t("skillsFinder.allFolders")}
          icon={<Layers size={14} className="text-ink-secondary" aria-hidden="true" />}
          onClick={() => onNavigate({ kind: "root" })}
        />
      </SidebarSection>

      <SidebarSection
        title={t("skillsFinder.group.bots")}
        dropTarget
        onDrop={handleUnassignBotDrop}
      >
        {departments.map((department) => {
          const deptBots = visibleBots.filter((b) => b.section === department);
          const expanded = !collapsedDepts.has(department);
          const deptSkillCount = directCountForLocation({ kind: "department", department }, snapshot, visibleBots);
          const isDeptActive = sameLocation(baseLoc, { kind: "department", department });
          return (
            <div key={department} className="flex flex-col gap-0.5">
              <FinderSidebarRow
                testId={`dept:${department}`}
                active={isDeptActive}
                label={department}
                count={deptSkillCount > 0 ? deptSkillCount : undefined}
                icon={expanded && deptBots.length > 0
                  ? <FolderOpen size={14} className="text-accent-text/85" aria-hidden="true" />
                  : <Folder size={14} className="text-accent-text/85" aria-hidden="true" />}
                expandable={deptBots.length > 0}
                expanded={expanded}
                dropTarget
                acceptsBot
                onToggleExpand={() => toggleDept(department)}
                onSpringOpen={() => openDept(department)}
                onClick={() => onNavigate({ kind: "department", department })}
                onDrop={(e) => handleDepartmentDrop(department, e)}
              />
              {expanded && deptBots.map((bot) => (
                <FinderSidebarRow
                  key={bot.id}
                  testId={`bot:${bot.id}`}
                  indent
                  active={sameLocation(baseLoc, { kind: "bot", botId: bot.id })}
                  label={bot.name}
                  count={directCountForLocation({ kind: "bot", botId: bot.id }, snapshot, visibleBots)}
                  icon={<BotAvatar bot={bot} size={15} />}
                  draggable
                  dropTarget
                  onDragStart={(e) => handleBotDragStart(bot, e)}
                  onClick={() => onNavigate({ kind: "bot", botId: bot.id })}
                  onDrop={(e) => onDropOnLocation({ kind: "bot", botId: bot.id }, e)}
                />
              ))}
            </div>
          );
        })}

        {unassignedBots.map((bot) => (
          <FinderSidebarRow
            key={bot.id}
            testId={`bot:${bot.id}`}
            active={sameLocation(baseLoc, { kind: "bot", botId: bot.id })}
            label={bot.name}
            count={directCountForLocation({ kind: "bot", botId: bot.id }, snapshot, visibleBots)}
            icon={<BotAvatar bot={bot} size={15} />}
            draggable
            dropTarget
            onDragStart={(e) => handleBotDragStart(bot, e)}
            onClick={() => onNavigate({ kind: "bot", botId: bot.id })}
            onDrop={(e) => onDropOnLocation({ kind: "bot", botId: bot.id }, e)}
          />
        ))}
      </SidebarSection>

      {((snapshot.devices?.length ?? 0) > 0 || activeComputer.length > 0 || snapshot.linkedFolders.length > 0 || snapshot.localAvailable) && (
        <SidebarSection title={t("skillsFinder.group.locations")}>
          {(snapshot.devices ?? []).map((device) => (
            <FinderSidebarRow
              key={`device:${device.id}`}
              testId={`device:${device.id}`}
              active={sameLocation(baseLoc, { kind: "device", deviceId: device.id })}
              label={device.label}
              count={directCountForLocation({ kind: "device", deviceId: device.id }, snapshot, visibleBots)}
              icon={<DeviceIcon kind={device.kind} />}
              dropTarget
              onClick={() => onNavigate({ kind: "device", deviceId: device.id })}
              onDrop={(e) => onDropOnLocation({ kind: "device", deviceId: device.id }, e)}
              trailing={<span className="me-1.5 flex items-center"><StatusDot status={device.status} /></span>}
            />
          ))}
          {activeComputer.map((loc) => (
            <FinderSidebarRow
              key={loc.id}
              testId={`computer:${loc.id}`}
              active={sameLocation(baseLoc, { kind: "computer", locationId: loc.id })}
              label={loc.label}
              count={loc.count}
              icon={<HardDrive size={14} className="text-ink-secondary" aria-hidden="true" />}
              onClick={() => onNavigate({ kind: "computer", locationId: loc.id })}
            />
          ))}
          {snapshot.linkedFolders.map((folder) => {
            const count = snapshot.skills.filter((s) => s.origin === "linked" && s.containerId === folder.id).length;
            return (
              <FinderSidebarRow
                key={folder.id}
                testId={`linked:${folder.id}`}
                active={sameLocation(baseLoc, { kind: "linked", folderId: folder.id })}
                label={folder.label}
                count={count}
                icon={<Folder size={14} className="text-ink-secondary" aria-hidden="true" />}
                onClick={() => onNavigate({ kind: "linked", folderId: folder.id })}
                trailing={(
                  <button
                    type="button"
                    aria-label={t("skillsFinder.unlinkFolder", { name: folder.label })}
                    onClick={(e) => { e.stopPropagation(); onUnlinkFolder(folder); }}
                    className="me-1 flex size-5 shrink-0 items-center justify-center rounded text-ink-tertiary opacity-0 hover:bg-ink/[0.08] hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              />
            );
          })}
          {snapshot.localAvailable && (
            <button
              type="button"
              onClick={onLinkFolder}
              className="mt-0.5 flex h-7 items-center gap-2 rounded-[6px] ps-5 pe-2 text-start text-[12px] text-ink-secondary hover:bg-ink/[0.05] hover:text-ink"
            >
              <FolderPlus size={13} aria-hidden="true" />
              <span className="truncate">{t("skillsFinder.linkFolder")}</span>
            </button>
          )}
        </SidebarSection>
      )}
    </aside>
  );
}
