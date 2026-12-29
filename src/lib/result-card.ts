import { ART_HEIGHT, ART_WIDTH, landscape, palettes, priceRow, type Scene } from "./result-art";
import { plainPreviewText } from "./plain-preview";

const privateDetail = /@|:\/\/|(?:^|[\s("'=])(?:~?\/|\.\.?\/|[a-z]:\\|\\\\)|\b(?:www\.|data:|mailto:|password|passcode|secret|bearer|token|api[ _-]?key|account|iban|routing number|(?:user|chat|thread|bot|message|session)?[ _-]?id\b)|\b[\da-f]{8}-[\da-f]{4}-|(?:\d[ .()-]{0,3}){9,}|\b[\w-]{28,}\b|\bsk-[\w-]{12,}/i;
const fileName = /\.(?:pdf|docx?|xlsx?|csv|zip|jpe?g|png|webp|heic|mov|mp4|mp3|wav)\b/i;

export interface ResultCard {
  title: string;
  body: string;
  signed: boolean;
}

export function resultCard(text: string): ResultCard {
  if (text.length > 40_000) return { title: "", body: "", signed: false };
  let fence = "";
  const rows = text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<attached-[^>]*>/gi, "")
    .split(/\r?\n/)
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = "";
        return "";
      }
      if (fence || /^\s*>/.test(line) || /^ {4}/.test(line) || /!\[|\x60/.test(line)) return "";
      const plain = plainPreviewText(line);
      if (!plain) return "";
      const cells = line.trim().split("|");
      const row = cells.length > 2 && !cells[0] && !cells.at(-1)
        ? cells.slice(1, -1).map((cell) => plainPreviewText(cell)).join("  ·  ")
        : plain;
      return privateDetail.test(row) || fileName.test(row) ? "…" : row;
    }).filter(Boolean);
  const title = rows[0] && rows[0].length <= 90 && !rows[0].includes("  ·  ") ? rows.shift()! : "";
  return { title, body: rows.join("\n"), signed: true };
}

export function resultWords(card: ResultCard): string {
  return [card.title.trim(), card.body.trim(), card.signed ? "MausBot" : ""].filter(Boolean).join("\n\n");
}

export function wrapResult(text: string, fits: (line: string) => boolean): string[] {
  if (!text.trim()) return [];
  const rows: string[] = [];
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const paragraph of text.trim().split("\n")) {
    let line = "";
    for (const word of paragraph.trim().split(/\s+/)) {
      const next = line ? line + " " + word : word;
      if (fits(next)) { line = next; continue; }
      if (line) rows.push(line);
      line = word;
      if (fits(line)) continue;
      line = "";
      for (const { segment } of segments.segment(word)) {
        if (line && !fits(line + segment)) { rows.push(line); line = ""; }
        line += segment;
      }
    }
    rows.push(line);
  }
  return rows;
}

export type PreviewStatus = "ready" | "empty" | "long" | "failed";

export function paintResult(canvas: HTMLCanvasElement, card: ResultCard, mark?: HTMLImageElement, scene: Scene = "alpine"): PreviewStatus {
  const title = card.title.trim(), body = card.body.trim();
  if (!title && !body) return "empty";
  if (title.length + body.length > 1200) return "long";
  const ctx = canvas.getContext("2d");
  if (!ctx) return "failed";
  const p = palettes[scene];
  const left = 26, right = ART_WIDTH - left;
  const heading = "750 23px system-ui", normal = "450 16px system-ui";
  const fit = (line: string) => ctx.measureText(line).width <= right - left;
  ctx.font = heading;
  const headlines = wrapResult(title, fit);
  ctx.font = normal;
  const lines = wrapResult(body, fit);
  const top = ART_HEIGHT + 16;
  const start = top + headlines.length * 29 + (headlines.length && lines.length ? 10 : 0);
  let y = start;
  const rows = lines.map((line, i) => {
    const price = priceRow(line);
    const listHeading = !price && line && priceRow(lines[i + 1] ?? "");
    if (listHeading) y += 14;
    const lead = i === 0 && headlines.length > 0 && line.length <= 32 && !price;
    const step = price ? 35 : !line ? 9 : lead || listHeading ? 32 : 24;
    const center = y + step / 2;
    y += step;
    return { line, price, lead, listHeading, center };
  });
  const height = y + (card.signed ? 72 : 28);
  const scale = 1080 / ART_WIDTH;
  if (height * scale > 2160) return "long";
  canvas.width = 1080;
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = p.paper;
  ctx.fillRect(0, 0, ART_WIDTH, height + 1);
  const sky = ctx.createLinearGradient(0, 0, 0, 76);
  sky.addColorStop(0, p.sky);
  sky.addColorStop(1, p.haze);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, ART_WIDTH, ART_HEIGHT);
  for (const shape of landscape(scene)) {
    ctx.fillStyle = shape.fill;
    ctx.fill(new Path2D(shape.d));
  }
  ctx.textBaseline = "middle";
  const draw = (line: string, font: string, color: string, center: number, end = false, width = right - left) => {
    const rtl = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(line);
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = end ? "right" : "start";
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.fillText(line, end || rtl ? right : left, center, width);
  };
  const rule = (at: number) => {
    ctx.fillStyle = p.rule;
    ctx.fillRect(left, at, right - left, 0.8);
  };
  headlines.forEach((line, i) => draw(line, heading, p.ink, top + 14 + i * 29));
  for (const { line, price, lead, listHeading, center } of rows) {
    if (price) {
      rule(center - 17.5);
      ctx.font = "650 16px system-ui";
      const amountWidth = ctx.measureText(price.amount).width;
      if (amountWidth < right - left - 35) {
        draw(price.name, normal, p.detail, center, false, right - left - amountWidth - 16);
        draw(price.amount, "650 16px system-ui", p.ink, center, true);
        continue;
      }
    }
    if (line) draw(line, lead ? "650 18px system-ui" : listHeading ? "650 15px system-ui" : normal, lead ? p.accent : p.detail, center);
  }
  if (card.signed) {
    rule(y + 12);
    if (mark) ctx.drawImage(mark, left - 3, y + 25, 34, 34);
    ctx.direction = "ltr";
    ctx.textAlign = "left";
    ctx.fillStyle = p.ink;
    ctx.font = "700 14px system-ui";
    ctx.fillText("MausBot", mark ? left + 37 : left, y + 43);
  }
  return "ready";
}
