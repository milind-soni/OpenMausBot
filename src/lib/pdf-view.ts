export interface PdfMatch { page: number; start: number; end: number }

/** Adds each place `needle` occurs in one page's text to `found`, stopping once it holds `cap` matches. */
export function findInPage(text: string, needle: string, page: number, found: PdfMatch[], cap: number): void {
  if (!needle) return;
  for (let at = text.indexOf(needle); at !== -1 && found.length < cap; at = text.indexOf(needle, at + needle.length)) {
    found.push({ page, start: at, end: at + needle.length });
  }
}

/** Where each page starts, in pixels, when page `n` is `heights[n - 1] * scale` tall and pages sit `gap` apart.
 * The array holds one more entry than there are pages: the last is where a page after the end would start. */
export function pageTops(heights: ArrayLike<number>, scale: number, gap: number): Float64Array {
  const tops = new Float64Array(heights.length + 1);
  for (let index = 0; index < heights.length; index += 1) tops[index + 1] = tops[index]! + Math.floor(heights[index]! * scale) + gap;
  return tops;
}

/** The 1-based page that `offset` falls in, given `tops` from `pageTops`. */
export function pageAt(tops: Float64Array, offset: number): number {
  let low = 0;
  let high = tops.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (tops[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

/** The page a third of the way down the view, and the first and last page within `margin` pixels of it (1-based). */
export function pagesInView(top: number, height: number, tops: Float64Array, margin: number): { current: number; first: number; last: number } {
  return {
    current: pageAt(tops, top + height / 3),
    first: pageAt(tops, top - margin),
    last: pageAt(tops, top + height + margin),
  };
}

const SAFE_LINK = /^(https?:|mailto:)/i;
const LETTER = { width: 612, height: 792 };
const real = (value: number) => Number.isFinite(value) && value > 0;

/** A page's size in points; one a damaged file gives as zero, negative or not a number is drawn as US Letter. */
export function usablePageSize(width: number, height: number): { width: number; height: number } {
  return real(width) && real(height) ? { width, height } : LETTER;
}

/** The scale that fits a page of `pageWidth` points into `roomWidth` pixels, the inside of the viewer's scroll box with
 * its padding already taken off; 1 until the box has a real width. */
export function fitToWidth(roomWidth: number, pageWidth: number): number {
  return real(roomWidth) && real(pageWidth) ? Math.max(0.1, roomWidth / pageWidth) : 1;
}

/** The web and email links among a page's annotations; any other link kind is dropped. */
export function pageLinks(annotations: Array<{ subtype?: string; url?: string; rect?: number[] }>): Array<{ url: string; rect: number[] }> {
  return annotations.flatMap((annotation) =>
    annotation.subtype === "Link" && typeof annotation.url === "string" && SAFE_LINK.test(annotation.url)
    && annotation.rect?.length === 4 && annotation.rect.every(Number.isFinite) ? [{ url: annotation.url, rect: annotation.rect }] : []);
}
