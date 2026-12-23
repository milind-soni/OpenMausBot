export function galleryLayout(count: number, width: number, height: number) {
  const gap = 12;
  const max = Math.max(1, Math.min(count, Math.floor((width + gap) / (128 + gap))));
  let columns = 1;
  let best = -Infinity;
  for (let c = 1; c <= max; c++) {
    const rows = Math.ceil(count / c);
    const w = (width + gap) / c - gap;
    const h = (height + gap) / rows - gap;
    const score = Math.min(w / 1.5, h) * (0.8 + 0.2 * count / (rows * c));
    if (score > best) { best = score; columns = c; }
  }
  const rows = Math.ceil(count / columns);
  const w = (width + gap) / columns - gap;
  const h = (height + gap) / rows - gap;
  const avatar = Math.round(Math.max(36, Math.min(200, w * 0.55, Math.max(92, h) * 0.48)));
  return { columns, rows, avatar, lastRowStart: (columns - count % columns) % columns + 1, scroll: h < 92 };
}

export function meetingElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pair = (n: number) => String(n % 60).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ":" : "") + pair(Math.floor(seconds / 60)) + ":" + pair(seconds);
}
