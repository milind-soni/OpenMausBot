import { useCallback, useEffect, useState } from "react";
import type { FinderMenuState } from "./FinderContextMenu";
import { parentLocation, sameLocation, type FinderBotSummary, type FinderLocation } from "./finder-model";

export function useFinderNavigation(initialBotId: string | null | undefined, visibleBots: readonly FinderBotSummary[]) {
  const initialLoc: FinderLocation = initialBotId ? { kind: "bot", botId: initialBotId } : { kind: "all-bots" };
  const [history, setHistory] = useState<FinderLocation[]>([initialLoc]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const location = history[historyIndex] ?? { kind: "all-bots" };

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectedFile, setSelectedFile] = useState("SKILL.md");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<FinderMenuState | null>(null);

  useEffect(() => {
    if (!initialBotId) return;
    const next: FinderLocation = { kind: "bot", botId: initialBotId };
    setHistory([next]);
    setHistoryIndex(0);
    setSelectedIds(new Set());
  }, [initialBotId]);

  const navigate = useCallback((next: FinderLocation) => {
    setContextMenu(null);
    setRenamingId(null);
    if (!sameLocation(location, next)) {
      setHistory([...history.slice(0, historyIndex + 1), next]);
      setHistoryIndex(historyIndex + 1);
    }
    setSelectedIds(new Set(next.kind === "skill" ? [next.skillId] : []));
    setSelectedFile("SKILL.md");
  }, [history, historyIndex, location]);

  const goBack = useCallback(() => {
    if (historyIndex > 0) {
      setHistoryIndex((i) => i - 1);
      setSelectedIds(new Set());
    }
  }, [historyIndex]);

  const goForward = useCallback(() => {
    if (historyIndex < history.length - 1) {
      setHistoryIndex((i) => i + 1);
      setSelectedIds(new Set());
    }
  }, [historyIndex, history.length]);

  const goUp = useCallback(() => {
    const parent = parentLocation(location, visibleBots);
    if (parent) navigate(parent);
  }, [location, visibleBots, navigate]);

  return {
    location, navigate, goUp, goBack, goForward, canBack: historyIndex > 0, canForward: historyIndex < history.length - 1,
    selectedIds, setSelectedIds, selectedFile, setSelectedFile,
    contextMenu, setContextMenu, renamingId, setRenamingId,
  };
}
