export const mermaidCache = new Map<string, string>();
const MERMAID_CACHE_MAX = 50;
export const MERMAID_CACHE_MAX_CHARS = 4 * 1024 * 1024;

export function rememberDiagram(key: string, svg: string) {
  if (svg.length > MERMAID_CACHE_MAX_CHARS) return;
  mermaidCache.set(key, svg);
  let chars = 0;
  for (const cached of mermaidCache.values()) chars += cached.length;
  for (const [oldest, oldestSvg] of mermaidCache) {
    if (mermaidCache.size <= MERMAID_CACHE_MAX && chars <= MERMAID_CACHE_MAX_CHARS) break;
    mermaidCache.delete(oldest);
    chars -= oldestSvg.length;
  }
}
