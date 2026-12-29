import { useCallback, useEffect, useRef, useState } from "react";

import { DEFAULT_CAP, DEFAULT_UPLOAD_MAX, refusalText, TEAM_FILES, uploadFile } from "@/lib/team-files";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import type { TeamFilesListing } from "../../../shared/team-files";

/** A file on its way up, or one that did not arrive, with why. */
export interface Upload { id: number; folder: string; file: File; state: "waiting" | "sending" | "failed"; problem?: string }

let made = 0;

/** The team's files as one person walks through them: the folder on screen, what is on its way into it, and changes. The
 * folder on screen stays until the next one has arrived. */
export function useTeamFiles() {
  const [listing, setListing] = useState<TeamFilesListing | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const reading = useRef<AbortController | null>(null), shown = useRef(""), limits = useRef({ uploadMax: DEFAULT_UPLOAD_MAX, cap: DEFAULT_CAP });
  const queue = useRef<Promise<void>>(Promise.resolve());

  const open = useCallback(async (path: string): Promise<void> => {
    reading.current?.abort();
    const reader = reading.current = new AbortController();
    try {
      const answer = await api<TeamFilesListing>(`${TEAM_FILES}?path=${encodeURIComponent(path)}`, { signal: reader.signal });
      if (reader.signal.aborted) return;
      shown.current = answer.path;
      limits.current = { uploadMax: answer.uploadMax, cap: answer.cap };
      setListing(answer);
      setFailed(null);
    } catch (error) {
      if (reader.signal.aborted) return;
      if (path && error instanceof ApiError && error.status === 404) return open("");
      setFailed(path);
    }
  }, []);
  useEffect(() => { void open(""); return () => reading.current?.abort(); }, [open]);

  const send = useCallback((one: Upload) => {
    const mark = (part: Partial<Upload>) => setUploads((now) => now.map((each) => (each.id === one.id ? { ...each, ...part } : each)));
    mark({ state: "waiting", problem: undefined });
    queue.current = queue.current.then(async () => {
      mark({ state: "sending" });
      try {
        await uploadFile(one.folder, one.file, limits.current.uploadMax);
        if (shown.current === one.folder) await open(one.folder);
        setUploads((now) => now.filter((each) => each.id !== one.id));
      } catch (error) {
        mark({ state: "failed", problem: refusalText(error, limits.current, t("teamFiles.uploadFailed")) });
      }
    });
  }, [open]);
  const add = useCallback((files: readonly File[]) => {
    const fresh = files.map((file): Upload => ({ id: ++made, folder: shown.current, file, state: "waiting" }));
    setUploads((now) => [...now, ...fresh]);
    fresh.forEach(send);
  }, [send]);

  /** Makes a change, then reads the folder again; answers why it was refused. */
  const change = useCallback(async (work: () => Promise<unknown>): Promise<string | void> => {
    let refused: string | undefined;
    try { await work(); } catch (error) { refused = refusalText(error, limits.current); }
    await open(shown.current);
    return refused;
  }, [open]);

  return { listing, failed, uploads: uploads.filter((one) => one.folder === (listing?.path ?? "")), open, add, retry: send, dismiss: (id: number) => setUploads((now) => now.filter((one) => one.id !== id)), change };
}
