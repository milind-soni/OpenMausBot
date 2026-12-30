type RowGrown = (row: Element, by: number) => void;

const transcripts = new WeakMap<Element, RowGrown>();

/** Hears of each row of the transcript in `scroller` that changes its height, until the returned call. */
export function onRowGrown(scroller: Element, grown: RowGrown): () => void {
  transcripts.set(scroller, grown);
  return () => { if (transcripts.get(scroller) === grown) transcripts.delete(scroller); };
}

/** Tells a row's transcript that the commit just made changed the row's height by `by` px, negative when it shrank. Said
 * in the row's own layout effect, so the transcript answers before the paint. */
export function rowGrown(row: Element, by: number): void {
  const scroller = row.closest(".glass-scroller");
  if (scroller) transcripts.get(scroller)?.(row, by);
}
