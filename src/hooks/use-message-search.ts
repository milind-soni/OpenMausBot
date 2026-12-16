import { useEffect, useState } from "react";
import type { SearchHit } from "@/lib/search-hit";
import { api } from "@/state/store";

const empty: SearchHit[] = [];

export function useMessageSearch(query: string, limit: number, delay: number, threadId?: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ url: string; hits: SearchHit[]; failed: boolean }>();
  const scope = threadId === undefined ? "" : `&threadId=${encodeURIComponent(threadId)}`;
  const url = query ? `/api/search?q=${encodeURIComponent(query)}&limit=${limit}${scope}` : "";

  useEffect(() => {
    setResult(undefined);
    if (!url) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const body = await api(url);
        if (active) setResult({ url, hits: Array.isArray(body?.hits) ? body.hits : empty, failed: false });
      } catch {
        if (active) setResult({ url, hits: empty, failed: true });
      }
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [url, delay, attempt]);

  const current = result?.url === url ? result : undefined;
  return {
    hits: current?.hits ?? empty,
    loading: !!url && !current,
    failed: current?.failed ?? false,
    retry: () => setAttempt((value) => value + 1),
  };
}
