// Orphaned per-bot skill folders under workspaces/<bot>/skills/<name> that have no entry in
// skill-state/<bot>/skills.json. They are never loaded by OpenMausBot and block re-importing or
// learning a skill with the same name. On startup (`mode: "start"`) this check only reports the
// problem so user files are never silently quarantined or pruned; explicit `doctor --data --fix`
// (`mode: "command"`) moves real folders/files into the doctor backup and unlinks unsafe symlinks.
import { lstatSync, readlinkSync } from "node:fs";

import {
  hasRealSkillsAncestors,
  listAllOrphanSkillDirs,
  listOrphanRecoveryStaging,
  moveIntoOrphanArchive,
  sweepOrphanRecoveryStaging,
  unlinkSymlinkEntry,
  type OrphanSkillDir,
} from "../../skill-orphans.ts";
import type { DoctorCheck } from "../types.ts";

export function orphanSkillsCheck(): DoctorCheck {
  return {
    id: "orphan-skills",
    title: "Orphaned skill folders",
    looksAt: "workspaces/<bot>/skills/<name> absent from skill-state/<bot>/skills.json",
    check(ctx) {
      const orphans = listAllOrphanSkillDirs(ctx.dataDir);
      const staged = listOrphanRecoveryStaging(ctx.dataDir);
      if (!orphans.length && !staged.length) return { status: "ok", summary: "None." };
      const orphanPreview = orphans.slice(0, 5).map((entry) => `${entry.botId}/${entry.name}`).join(", ");
      const orphanSuffix = orphans.length > 5 ? ", …" : "";
      const stagedPreview = staged.slice(0, 5).map((entry) => `${entry.botId}/${entry.entry}`).join(", ");
      const stagedSuffix = staged.length > 5 ? ", …" : "";
      let summary: string;
      if (orphans.length && staged.length) {
        summary = `${orphans.length} orphaned skill folder${orphans.length === 1 ? "" : "s"} without a manifest entry (${orphanPreview}${orphanSuffix}) and ${staged.length} staged recovery folder${staged.length === 1 ? "" : "s"} in doctor-backups/orphan-recovery.`;
      } else if (orphans.length) {
        summary = `${orphans.length} orphaned skill folder${orphans.length === 1 ? "" : "s"} without a manifest entry (${orphanPreview}${orphanSuffix}).`;
      } else {
        summary = `${staged.length} staged recovery folder${staged.length === 1 ? "" : "s"} left in doctor-backups/orphan-recovery (${stagedPreview}${stagedSuffix}).`;
      }
      return {
        status: "problem",
        fixable: ctx.mode === "command",
        detail: orphans,
        summary,
        ...(ctx.mode === "command"
          ? {}
          : { instruction: 'Run "openmausbot doctor --data --fix" to move orphaned skill folders into doctor-backups, or recover them via the bot skills API.' }),
      };
    },
    fix(ctx, finding, backup) {
      if (ctx.mode !== "command") {
        throw new Error("orphaned skill folders are moved only when doctor --fix is run explicitly");
      }
      const orphans = finding.detail as OrphanSkillDir[];
      let moved = 0;
      let unlinked = 0;
      const failed: string[] = [];
      for (const orphan of orphans) {
        if (!hasRealSkillsAncestors(orphan.botId, ctx.dataDir)) {
          failed.push(`${orphan.botId}/${orphan.name}`);
          continue;
        }
        let stat;
        try {
          stat = lstatSync(orphan.path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ENOENT") continue;
          failed.push(`${orphan.botId}/${orphan.name}`);
          continue;
        }
        try {
          if (stat.isSymbolicLink()) {
            let linkTarget = "";
            try {
              linkTarget = readlinkSync(orphan.path);
            } catch {
              linkTarget = "";
            }
            const note = linkTarget
              ? `removed unsafe symlink in skills folder (target: ${linkTarget})`
              : "removed unsafe symlink in skills folder";
            backup.note("orphan-skills", note, orphan.path);
            unlinkSymlinkEntry(orphan.path);
            unlinked += 1;
          } else {
            const archivedTo = moveIntoOrphanArchive(orphan.path, orphan.botId, orphan.name, ctx.dataDir);
            if (!archivedTo) {
              failed.push(`${orphan.botId}/${orphan.name}`);
              continue;
            }
            const action = orphan.unsafe
              ? `moved stray file into orphan archive (${archivedTo})`
              : `moved orphaned skill folder into orphan archive (${archivedTo})`;
            backup.note("orphan-skills", action, orphan.path);
            moved += 1;
          }
        } catch {
          failed.push(`${orphan.botId}/${orphan.name}`);
        }
      }
      const swept = sweepOrphanRecoveryStaging(ctx.dataDir);
      const allFailed = [...failed, ...swept.failed];
      if (allFailed.length > 0) {
        throw new Error(`could not quarantine ${allFailed.length} orphaned skill folder${allFailed.length === 1 ? "" : "s"} (${allFailed.slice(0, 5).join(", ")})`);
      }
      const parts: string[] = [];
      if (moved) parts.push(`archived ${moved} into doctor-backups/orphan-skills`);
      if (unlinked) parts.push(`removed ${unlinked} unsafe symlink${unlinked === 1 ? "" : "s"}`);
      if (swept.moved) parts.push(`promoted ${swept.moved} staged recovery folder${swept.moved === 1 ? "" : "s"}`);
      if (!parts.length) return "Nothing left to move.";
      const joined = parts.join(" and ");
      return `${joined[0]!.toUpperCase()}${joined.slice(1)}.`;
    },
  };
}
