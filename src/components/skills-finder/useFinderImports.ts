import { useCallback, useState } from "react";

import { t } from "@/lib/i18n";
import type { PluginReview, SkillImportConflict, WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { importWorkspaceSkillsApi, SkillImportConflictError, type ImportSkillsInput } from "./finder-api";
import type { DroppedSkillPayload } from "./finder-drop";
import { scopeForLocation, type FinderBaseLocation } from "./finder-model";
import type { CollisionResolution } from "./SkillCollisionDialog";

export function useFinderImports({
  refresh,
  showAdded,
  setBusy,
  setStatusError,
  setPromptError,
}: {
  refresh: () => Promise<void>;
  showAdded: (added: readonly WorkspaceSkillItem[], updated?: boolean) => void;
  setBusy: (busy: boolean) => void;
  setStatusError: (message: string) => void;
  setPromptError: (message: string) => void;
}) {
  const [pluginReviews, setPluginReviews] = useState<Array<{ review: PluginReview; input: ImportSkillsInput }>>([]);
  const [collisions, setCollisions] = useState<Array<{ conflicts: SkillImportConflict[]; input: ImportSkillsInput }>>([]);

  const runAskImport = useCallback(async (input: ImportSkillsInput): Promise<{ skills: WorkspaceSkillItem[]; errors: string[] }> => {
    try {
      const { skills, plugin, errors } = await importWorkspaceSkillsApi({ ...input, onCollision: "ask" });
      if (plugin) setPluginReviews((waiting) => [...waiting, { review: plugin, input }]);
      return { skills, errors };
    } catch (cause) {
      if (cause instanceof SkillImportConflictError) {
        setPromptError("");
        setCollisions((waiting) => [...waiting, { conflicts: cause.conflicts, input }]);
        return { skills: [], errors: [] };
      }
      throw cause;
    }
  }, [setPromptError]);

  const importPayloads = useCallback(async (payloads: readonly DroppedSkillPayload[], target: FinderBaseLocation) => {
    if (!payloads.length) return;
    setBusy(true);
    setStatusError("");
    const scope = scopeForLocation(target);
    const added: WorkspaceSkillItem[] = [];
    const errors: string[] = [];
    try {
      for (const payload of payloads) {
        const input: ImportSkillsInput = payload.kind === "archive"
          ? { archiveBase64: payload.archiveBase64, filename: payload.filename, scope }
          : { files: payload.files, scope };
        const res = await runAskImport(input);
        added.push(...res.skills);
        errors.push(...res.errors);
      }
      if (added.length) {
        await refresh();
        showAdded(added);
      }
      if (errors.length) setStatusError(errors.join("; "));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  }, [runAskImport, refresh, showAdded, setBusy, setStatusError]);

  const pluginReview = pluginReviews[0];
  const closePluginReview = () => {
    setPromptError("");
    setPluginReviews((waiting) => waiting.slice(1));
  };

  const addReviewedPlugin = async () => {
    if (!pluginReview) return;
    setBusy(true);
    setPromptError("");
    try {
      const { skills, errors } = await importWorkspaceSkillsApi({ ...pluginReview.input, pluginDigest: pluginReview.review.digest });
      closePluginReview();
      await refresh();
      showAdded(skills);
      if (errors.length) setStatusError(errors.join("; "));
    } catch (cause) {
      setPromptError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  };

  const collisionItem = collisions[0];
  const closeCollision = () => {
    setPromptError("");
    setCollisions((waiting) => waiting.slice(1));
  };

  const resolveCollision = async (policy: CollisionResolution) => {
    if (!collisionItem) return;
    setBusy(true);
    setPromptError("");
    try {
      const { skills, errors } = await importWorkspaceSkillsApi({ ...collisionItem.input, onCollision: policy });
      closeCollision();
      await refresh();
      showAdded(skills, policy !== "rename");
      if (errors.length) setStatusError(errors.join("; "));
    } catch (cause) {
      setPromptError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  };

  return {
    runAskImport,
    importPayloads,
    pluginReview,
    closePluginReview,
    addReviewedPlugin,
    collisionItem,
    closeCollision,
    resolveCollision,
  };
}
