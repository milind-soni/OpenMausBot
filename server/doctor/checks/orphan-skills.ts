// Orphaned per-bot skill folders under workspaces/<bot>/skills/<name> that have no entry in
// skill-state/<bot>/skills.json. They are never loaded by OpenMausBot and block re-importing or
// learning a skill with the same name. On startup (`mode: "start"`) this check only reports the
// problem so user files are never silently quarantined or pruned; explicit `doctor --data --fix`
// (`mode: "command"`) moves real folders/files into the doctor backup and unlinks unsafe symlinks.
import { lstatSync } from "node:fs";

import { hasRealSkillsAncestors, listAllOrphanSkillDirs, unlinkSymlinkEntry, type OrphanSkillDir } from "../../skill-orphans.ts";
import type { DoctorCheck } from "../types.ts";

export function orphanSkillsCheck(): DoctorCheck {
  return {
    id: "orphan-skills",
    title: "Orphaned skill folders",
    looksAt: "workspaces/<bot>/skills/<name> absent from skill-state/<bot>/skills.json",
    check(ctx) {
      const orphans = listAllOrphanSkillDirs(ctx.dataDir);
      if (!orphans.length) return { status: "ok", summary: "None." };
      const preview = orphans.slice(0, 5).map((entry) => `${entry.botId}/${entry.name}`).join(", ");
      const suffix = orphans.length > 5 ? ", …" : "";
      return {
        status: "problem",
        fixable: ctx.mode === "command",
        detail: orphans,
        summary: `${orphans.length} orphaned skill folder${orphans.length === 1 ? "" : "s"} without a manifest entry (${preview}${suffix}).`,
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
            unlinkSymlinkEntry(orphan.path);
            backup.note("orphan-skills", "removed unsafe symlink in skills folder", orphan.path);
            unlinked += 1;
          } else {
            const action = orphan.unsafe ? "moved stray file out of skills folder" : "moved orphaned skill folder into backup";
            backup.move("orphan-skills", orphan.path, action);
            moved += 1;
          }
        } catch {
          failed.push(`${orphan.botId}/${orphan.name}`);
        }
      }
      if (failed.length > 0) {
        throw new Error(`could not quarantine ${failed.length} orphaned skill folder${failed.length === 1 ? "" : "s"} (${failed.slice(0, 5).join(", ")})`);
      }
      const parts: string[] = [];
      if (moved) parts.push(`Moved ${moved} into the backup`);
      if (unlinked) parts.push(`removed ${unlinked} unsafe symlink${unlinked === 1 ? "" : "s"}`);
      return parts.length ? `${parts.join(" and ")}.` : "Nothing left to move.";
    },
  };
}
