interface Report {
  readonly kind: string;
  readonly at: number;
  readonly id: string;
  readonly unread: boolean;
  readonly tab: string;
  readonly origin?: { readonly botId: string; readonly threadId: string; readonly messageId?: string | undefined } | undefined;
}

export function weeklyResults(rows: readonly Report[], now: number) {
  const seen = new Set<string>();
  const bots = new Set<string>();
  let unread = 0;
  for (const row of rows) {
    if (row.kind !== "result" || row.at < now - 7 * 86400000 || row.at > now + 60000) continue;
    const key = row.origin?.messageId ? JSON.stringify([row.origin.threadId, row.origin.messageId]) : row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.origin?.botId) bots.add(row.origin.botId);
    if (row.tab === "info" && row.unread) unread++;
  }
  return { reports: seen.size, bots: bots.size, unread };
}
