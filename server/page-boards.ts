// A page's designs found in its text, so a bot can send only the ones that are new or changed.
const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
/** Elements HTML lets a page leave open. */
const LOOSE = new Set(["li", "p", "dt", "dd", "option", "tr", "td", "th", "thead", "tbody", "tfoot", "colgroup", "html", "head", "body"]);

interface Piece {
  kind: "artboard" | "section" | "style";
  name: string;
  start: number;
  /** Where its end tag starts. */
  inner: number;
  end: number;
  section?: Piece;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": "\"", "&#39;": "'", "&lt;": "<", "&gt;": ">" };
function attribute(tag: string, name: string): string | undefined {
  const found = new RegExp(`\\s${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+)))?(?=[\\s/]|$)`, "i").exec(tag);
  return found ? (found[1] ?? found[2] ?? found[3] ?? "").replace(/&(?:amp|quot|#39|lt|gt);/g, (entity) => ENTITIES[entity]!).replace(/\s+/g, " ").trim() : undefined;
}

/** Null when a design's end cannot be told from the text. */
function piecesOf(html: string): Piece[] | null {
  const pieces: Piece[] = [];
  const open: Array<{ name: string; piece?: Piece }> = [];
  TAG.lastIndex = 0;
  for (let match = TAG.exec(html); match; match = TAG.exec(html)) {
    const [whole, closing, given, rest = ""] = match;
    if (!given) continue;
    const name = given.toLowerCase();
    const after = match.index + whole.length;
    if (closing) {
      let at = open.length - 1;
      while (at >= 0 && open[at]!.name !== name) at -= 1;
      if (at < 0) continue;
      const [closed, ...left] = open.splice(at);
      if (left.some((element) => element.piece || !LOOSE.has(element.name))) return null;
      if (closed!.piece) Object.assign(closed!.piece, { inner: match.index, end: after });
      continue;
    }
    if (RAW.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, "gi");
      close.lastIndex = after;
      const ended = close.exec(html);
      if (!ended) return null;
      if (name === "style" && !open.some((element) => element.piece?.kind === "artboard")) {
        pieces.push({ kind: "style", name: "", start: match.index, inner: ended.index, end: close.lastIndex });
      }
      TAG.lastIndex = close.lastIndex;
      continue;
    }
    if (VOID.has(name) || rest.trimEnd().endsWith("/")) continue;
    const around = open.map((element) => element.piece).filter((piece) => piece !== undefined);
    const inside = around.some((piece) => piece.kind === "artboard");
    const artboard = inside ? undefined : attribute(rest, "data-artboard");
    const section = inside || artboard !== undefined ? undefined : attribute(rest, "data-section");
    const element: (typeof open)[number] = { name };
    if (artboard !== undefined || section !== undefined) {
      element.piece = { kind: artboard === undefined ? "section" : "artboard", name: artboard ?? section!, start: match.index, inner: -1, end: -1, ...(around.length ? { section: around[around.length - 1]! } : {}) };
      pieces.push(element.piece);
    }
    open.push(element);
  }
  return pieces.some((piece) => piece.end === -1) ? null : pieces;
}

const WHOLE = "Send the whole page without add instead.";

/** `page` with the designs of `added` in it: one with a name the page has takes its place, any other goes after the rest
 * of its section, or after everything. */
export function withAddedBoards(page: string, added: string): { ok: true; html: string } | { ok: false; error: string } {
  const now = piecesOf(page), more = piecesOf(added);
  const boards = more?.filter((piece) => piece.kind === "artboard") ?? [];
  if (!more || !boards.length) return { ok: false, error: `add: html must hold one or more whole elements with data-artboard, every tag closed. ${WHOLE}` };
  if (!now?.some((piece) => piece.kind === "artboard")) return { ok: false, error: `add: that page has no designs (data-artboard) to add to. ${WHOLE}` };
  const top = now.filter((piece) => piece.kind !== "style" && !piece.section);
  const last = top[top.length - 1]!;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const placed = new Set<Piece>();
  for (const board of boards) {
    const text = added.slice(board.start, board.end);
    const old = now.find((piece) => piece.kind === "artboard" && piece.name === board.name);
    const home = board.section && now.find((piece) => piece.kind === "section" && piece.name === board.section!.name);
    if (old) edits.push({ start: old.start, end: old.end, text });
    else if (home) edits.push({ start: home.inner, end: home.inner, text: `${text}\n` });
    else if (!board.section) edits.push({ start: last.end, end: last.end, text: `\n${text}` });
    else if (!placed.has(board.section)) {
      placed.add(board.section);
      edits.push({ start: last.end, end: last.end, text: `\n${added.slice(board.section.start, board.section.end)}` });
    }
  }
  const styles = more.filter((piece) => piece.kind === "style").map((piece) => added.slice(piece.start, piece.end)).filter((style) => !page.includes(style));
  if (styles.length) {
    const before = now.filter((piece) => piece.kind === "style" && piece.end <= top[0]!.start).pop();
    const at = before?.end ?? top[0]!.start;
    edits.push({ start: at, end: at, text: styles.join("\n") });
  }
  let html = page;
  edits.map((edit, order) => ({ ...edit, order })).sort((a, b) => b.start - a.start || Number(b.end > b.start) - Number(a.end > a.start) || b.order - a.order)
    .forEach(({ start, end, text }) => { html = html.slice(0, start) + text + html.slice(end); });
  return { ok: true, html };
}
