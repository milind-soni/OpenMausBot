import { useCallback, useEffect, useRef, useState } from "react";
import { PhotoPlayback } from "../../../plugins/google-photos/src/playback";
import type { AppDocument } from "../../../shared/app";
import type { PhotoFrameSnapshot } from "../../../shared/dashboard-photos";
import { PHOTO_FRAME_RPC, RPC_HOST_REFUSED } from "../../../shared/app-frame/bridge";
import { serverFetch } from "@/lib/relay-server";
import { api } from "@/state/api";
import { AppFrame, type AppFrameHandle } from "../app/AppFrame";
import type { WidgetSetup } from "./widget";

const pathFor = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/dashboard/photos`;
const refreshMs = 30_000;

function usePhotoLoader(botId: string) {
  return useCallback(async (album: string, id: string, preview: boolean, signal: AbortSignal) => {
    const params = new URLSearchParams({ album, id, ...(preview ? { preview: "1" } : {}) });
    const response = await serverFetch(`${pathFor(botId)}/image?${params}`, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Photo unavailable");
    return response.blob();
  }, [botId]);
}

export function PhotoFrameConfiguration({ botId, onShowFrame }: { botId: string; onShowFrame?: () => void }) {
  const [doc, setDoc] = useState<AppDocument>();
  const [preview, setPreview] = useState<PhotoFrameSnapshot>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const handle = useRef<AppFrameHandle | null>(null);
  const load = usePhotoLoader(botId);
  const path = pathFor(botId);

  useEffect(() => {
    const stop = new AbortController();
    void api<AppDocument>(`${path}/document`, { signal: stop.signal }).then(setDoc, (failure: unknown) => {
      if (!stop.signal.aborted) setError(failure instanceof Error ? failure.message : "Google Photos is unavailable.");
    });
    return () => stop.abort();
  }, [path, retry]);

  return <div className="min-w-0 space-y-2 rounded-xl border border-hairline p-4">
    <h2 className="text-base font-semibold text-ink">Photo Frame</h2>
    {error && <div role="alert" className="space-y-2 text-sm text-ink-secondary">
      <p>{error}</p>
      <button type="button" className="ui-button ui-button-md ui-button-pill" onClick={() => { setError(""); setRetry((value) => value + 1); }}>Try again</button>
    </div>}
    {!doc && !error && <p role="status" className="text-sm text-ink-secondary">Loading photo frame settings…</p>}
    {doc && <AppFrame
      doc={doc}
      botId={botId}
      threadId="plugin:google-photos"
      title="Google Photos settings"
      height={155}
      handle={handle}
      onHeight={() => undefined}
      onProblem={() => undefined}
      onTeardownRequested={() => undefined}
      callRpc={async (method, params) => {
        const refused = (message: string) => ({ ok: false as const, status: 409, error: { code: RPC_HOST_REFUSED, message } });
        if (method !== PHOTO_FRAME_RPC) return refused("This action is unavailable in the photo frame.");
        if (params.action === "show-frame") {
          if (onShowFrame) setTimeout(onShowFrame, 0);
          return { ok: true, result: {} };
        }
        if (params.action === "clear-preview") {
          setPreview(undefined);
        }
        try {
          const result = params.action === "status"
            ? await api(`${path}/configuration`)
            : await api(`${path}/configuration`, { method: "POST", body: JSON.stringify(params), timeoutMs: 55_000 });
          if (params.action === "preview") setPreview(result as PhotoFrameSnapshot);
          if (params.action === "connect" || params.action === "save") setPreview(undefined);
          return { ok: true, result };
        } catch (failure) {
          return refused(failure instanceof Error ? failure.message : "Google Photos is unavailable.");
        }
      }}
    />}
    {preview && <PhotoPlayback source={preview} load={load} preview />}
  </div>;
}

export function DashboardPhotoBackground({ botId, onSetupChange }: { botId: string; onSetupChange: (status: WidgetSetup) => void }) {
  const [snapshot, setSnapshot] = useState<PhotoFrameSnapshot>();
  const [error, setError] = useState(false);
  const load = usePhotoLoader(botId);

  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh(background: boolean) {
      try {
        const next = await api<PhotoFrameSnapshot>(pathFor(botId), { background, signal: stop.signal, timeoutMs: 40_000 });
        if (stop.signal.aborted) return;
        setSnapshot((current) => current && current.albumId === next.albumId && current.photos.length === next.photos.length
          && current.photos.every((id, index) => id === next.photos[index]) ? current : next);
        onSetupChange(next.albumId && next.photos.length ? "ready" : "needs-setup");
        setError(false);
      } catch {
        if (stop.signal.aborted) return;
        onSetupChange("unavailable");
        setError(true);
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(() => void refresh(true), refreshMs);
      }
    }
    void refresh(false);
    return () => { stop.abort(); clearTimeout(timer); };
  }, [botId, onSetupChange]);

  return <>
    {snapshot?.albumId && snapshot.photos.length > 0 && <PhotoPlayback source={snapshot} load={load} />}
    {error && <p role="status" className="absolute bottom-3 right-16 z-10 rounded-lg bg-card p-2 text-sm text-ink-secondary">
      Photo frame unavailable. Check photo frame settings.
    </p>}
  </>;
}
