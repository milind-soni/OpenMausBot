import { useEffect, useState } from "react";
import type { PhotoFrameSnapshot } from "../../../shared/dashboard-photos.ts";

type LoadPhoto = (album: string, id: string, preview: boolean, signal: AbortSignal) => Promise<Blob>;
const rotationMs = 60_000;
const transitionMs = 650;

function shuffled(ids: string[], last?: string) {
  const queue = [...ids];
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j]!, queue[i]!];
  }
  if (queue.length > 1 && queue[0] === last) queue.push(queue.shift()!);
  return queue;
}

async function decodePhoto(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    return url;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export function PhotoPlayback({ source, load, preview = false }: {
  source: PhotoFrameSnapshot;
  load: LoadPhoto;
  preview?: boolean;
}) {
  const [layers, setLayers] = useState<{ previous?: string; current?: string }>({});
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    const { albumId } = source;
    const photos = [...new Set(source.photos)];
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let current: string | undefined;
    let last: string | undefined;
    let lastReveal = 0;
    const urls = new Set<string>();
    let queue = shuffled(photos);
    const release = (url: string) => {
      urls.delete(url);
      URL.revokeObjectURL(url);
    };
    setLayers({});
    setImageFailed(false);

    const advance = async () => {
      if (!albumId || !photos.length || stop.signal.aborted) return;
      const choices = new Set<string>();
      while (choices.size < photos.length) {
        if (!queue.length) queue = shuffled(photos, last);
        const id = queue.shift()!;
        if (choices.has(id)) continue;
        choices.add(id);
        if (id === last) continue;
        try {
          const url = await decodePhoto(await load(albumId, id, preview, stop.signal), stop.signal);
          if (stop.signal.aborted) {
            URL.revokeObjectURL(url);
            return;
          }
          urls.add(url);
          const previous = current;
          const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          last = id;
          current = url;
          const reveal = () => {
            if (stop.signal.aborted) return;
            lastReveal = performance.now();
            setLayers({ current: url, ...(previous && !reduced ? { previous } : {}) });
            setImageFailed(false);
            if (previous && reduced) release(previous);
            if (previous && !reduced) {
              timer = setTimeout(() => {
                setLayers({ current: url });
                release(previous);
                void advance();
              }, transitionMs);
            } else if (!preview && photos.length > 1) {
              void advance();
            }
          };
          if (previous) timer = setTimeout(reveal, Math.max(0, lastReveal + rotationMs - performance.now()));
          else reveal();
          return;
        } catch {
          if (stop.signal.aborted) return;
        }
      }
      if (!current) setImageFailed(true);
      if (!preview) timer = setTimeout(() => void advance(), 10_000);
    };
    void advance();
    return () => {
      stop.abort();
      clearTimeout(timer);
      for (const url of urls) release(url);
    };
  }, [source, load, preview]);

  if (preview) {
    if (!source.photos.length) return <p role="status" className="text-sm text-ink-secondary">This album is empty.</p>;
    if (imageFailed) return <p role="status" className="text-sm text-ink-secondary">Couldn’t load the album preview.</p>;
    return layers.current
      ? <img src={layers.current} alt="Photo from the selected album" className="max-h-44 max-w-full rounded-lg object-contain" />
      : <p role="status" className="text-sm text-ink-secondary">Loading album preview…</p>;
  }

  return <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden" data-photo-frame>
    {layers.previous && <img key={layers.previous} src={layers.previous} alt="" className="absolute inset-0 size-full object-cover object-center" />}
    {layers.current && <img key={layers.current} src={layers.current} alt="" className="dashboard-photo-enter absolute inset-0 size-full object-cover object-center motion-reduce:animate-none" />}
  </div>;
}
