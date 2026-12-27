// This computer's memory, CPU and disk for the window rail's ring (src/components/RailUsage.tsx), read from this app's own
// server: /api/diagnostics/system (server/system-resources.ts). The route is admin scope like every diagnostic, so only an
// owner or an admin asks; anyone else's page sends nothing and reads "none".
import { useEffect, useRef, useState } from "react";

import { api } from "@/state/api";
import type { LocaleKey } from "@/locales";
import { asAdmin } from "./admin-scope";
import { intlLocale, t } from "./i18n";

export const SYSTEM_RESOURCES_PATH = "/api/diagnostics/system";

export interface SystemResources {
  memory: { totalBytes: number; freeBytes: number };
  /** Null until the server took two reads a moment apart. */
  cpu: { cores: number; usedPercent: number | null };
  /** Null where the volume could not be read. */
  disk: { totalBytes: number; freeBytes: number } | null;
  /** Epoch ms of the reading. */
  at: number;
}

export type SystemState =
  | { status: "unknown" }
  | { status: "none" }
  | { status: "ready"; answer: SystemResources };

export type ResourceKind = "memory" | "cpu" | "disk";
export interface ResourceRow {
  kind: ResourceKind;
  /** Whole percent used; null where this part of the reading is missing. */
  usedPercent: number | null;
}

const percent = (part: number, whole: number): number | null => (whole > 0 ? Math.floor(Math.min(100, Math.max(0, (100 * part) / whole))) : null);

/** Memory, CPU and disk, in the order the sheet lists them. */
export function resourceRows(answer: SystemResources): ResourceRow[] {
  const { memory, cpu, disk } = answer;
  return [
    { kind: "memory", usedPercent: percent(memory.totalBytes - memory.freeBytes, memory.totalBytes) },
    { kind: "cpu", usedPercent: cpu.usedPercent === null ? null : percent(cpu.usedPercent, 100) },
    { kind: "disk", usedPercent: disk ? percent(disk.totalBytes - disk.freeBytes, disk.totalBytes) : null },
  ];
}

/** The fullest of them, for the ring; null with no reading at all. */
export const fullest = (rows: readonly Pick<ResourceRow, "usedPercent">[]): number | null =>
  rows.reduce<number | null>((most, row) => (row.usedPercent === null ? most : Math.max(most ?? 0, row.usedPercent)), null);

/** "43.6 GB" to one decimal, or terabytes from 1024 GB. */
export function sizeWords(bytes: number): string {
  const terabytes = bytes >= 1024 ** 4;
  const digits = terabytes ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { minimumFractionDigits: 1, maximumFractionDigits: 1 };
  const value = new Intl.NumberFormat(intlLocale(), digits).format(terabytes ? bytes / 1024 ** 4 : bytes / 1024 ** 3);
  return t(terabytes ? "railUsage.tb" : "railUsage.gb", { value });
}

export const RESOURCE_LABEL: Record<ResourceKind, LocaleKey> = { memory: "railUsage.memory", cpu: "railUsage.cpu", disk: "railUsage.disk" };

/** What a screen reader reads for the ring: "This computer, Memory 90% used, CPU 5% used"; a part with no reading is left out. */
export function computerLine(rows: readonly ResourceRow[]): string {
  return [t("railUsage.computer"), ...rows.flatMap((row) => (row.usedPercent === null ? [] : [`${t(RESOURCE_LABEL[row.kind])} ${t("planUsage.used", { used: row.usedPercent })}`]))].join(", ");
}

const isResources = (value: unknown): value is SystemResources => {
  if (typeof value !== "object" || value === null) return false;
  const { memory, cpu, disk } = value as Partial<SystemResources>;
  return typeof memory?.totalBytes === "number" && typeof memory.freeBytes === "number" && typeof cpu?.cores === "number"
    && (cpu.usedPercent === null || typeof cpu.usedPercent === "number")
    && (disk === null || (typeof disk?.totalBytes === "number" && typeof disk.freeBytes === "number"));
};

/** A server without the route, or a session it refuses: there is nothing to read here. Anything else (offline, asleep) keeps the last reading. */
const nothingToRead = (cause: unknown): boolean => {
  const status = typeof cause === "object" && cause !== null ? (cause as { status?: unknown }).status : undefined;
  return status === 401 || status === 403 || status === 404;
};

export interface SystemReadOptions {
  /** False sends nothing and reads "none". */
  enabled: boolean;
  /** Read again this often while the page is in sight. */
  everyMs: number;
}

/** The reading, read now and again every `everyMs`; `again` reads once more now, for a Refresh. */
export function useSystemResources({ enabled, everyMs }: SystemReadOptions): { state: SystemState; again: () => Promise<void> } {
  const [state, setState] = useState<SystemState>({ status: "unknown" });
  const read = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!enabled) return;
    let active = true, nothing = false;
    let pending: Promise<void> | undefined;
    const ask = () => {
      if (nothing) return Promise.resolve();
      return pending ??= asAdmin(SYSTEM_RESOURCES_PATH, () => api<unknown>(SYSTEM_RESOURCES_PATH, { background: true }), null)
        .then((answer) => {
          if (!active) return;
          if (isResources(answer)) setState({ status: "ready", answer });
          else { nothing = true; setState((last) => (last.status === "none" ? last : { status: "none" })); }
        }, (cause: unknown) => {
          if (active && nothingToRead(cause)) { nothing = true; setState((last) => (last.status === "none" ? last : { status: "none" })); }
        }).finally(() => { pending = undefined; });
    };
    read.current = ask;
    void ask();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void ask(); }, everyMs);
    const shown = () => { if (document.visibilityState === "visible") void ask(); };
    document.addEventListener("visibilitychange", shown);
    return () => {
      active = false;
      read.current = async () => {};
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [enabled, everyMs]);
  return { state: enabled ? state : { status: "none" }, again: () => read.current() };
}
