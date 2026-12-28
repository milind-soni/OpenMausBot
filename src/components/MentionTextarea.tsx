import { cn } from "@/lib/cn";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type TextareaHTMLAttributes } from "react";
import { type MentionPeer } from "@/lib/mentions";
import { MentionText } from "./MentionText";

const TEXT_LAYOUT = ["font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-feature-settings", "font-variation-settings",
  "letter-spacing", "word-spacing", "line-height", "text-indent", "tab-size", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "scrollbar-width", "scrollbar-gutter", "text-transform", "text-align"] as const;
const BORDER_WIDTHS = ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"] as const;
// A theme can bring its own font (data-theme with --font-sans on the root), so it counts too.
const ROOT_TEXT_SETTINGS = ["data-skin", "data-theme", "data-font", "data-chat-text-size"];
const MAX_LINES = 6;

/** True when `after` is `before` with one run of text inserted and nothing removed, so the field cannot have lost a line. */
export function onlyInserted(before: string, after: string): boolean {
  if (after.length < before.length) return false;
  let head = 0;
  while (head < before.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return head + tail === before.length;
}

/** Scroll the field so the caret's line is in view. The browser does this when the person types, but not when the app
 * writes the text itself (as list numbering does), so a new line past the field's last row would stay hidden. */
export function revealCaret(input: HTMLTextAreaElement): void {
  const style = getComputedStyle(input);
  const doc = input.ownerDocument;
  const probe = doc.createElement("div");
  for (const property of TEXT_LAYOUT) probe.style.setProperty(property, style.getPropertyValue(property));
  Object.assign(probe.style, { position: "absolute", top: "0", left: "0", visibility: "hidden", boxSizing: "border-box",
    width: `${input.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word" });
  probe.textContent = input.value.slice(0, input.selectionEnd);
  const mark = probe.appendChild(doc.createElement("span"));
  mark.textContent = "\u200b";
  doc.body.appendChild(probe);
  const top = mark.offsetTop;
  const bottom = top + (parseFloat(style.lineHeight) || mark.offsetHeight);
  probe.remove();
  const lowest = bottom + (parseFloat(style.paddingBottom) || 0) - input.clientHeight;
  const highest = top - (parseFloat(style.paddingTop) || 0);
  if (input.scrollTop < lowest) input.scrollTop = lowest;
  else if (input.scrollTop > highest) input.scrollTop = highest;
}

export function MentionTextarea({ inputRef, peers, everyone = false, wrapperClassName, ghost, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  wrapperClassName?: string;
  /** Drawn over the empty field in its own text layout, in place of the placeholder. */
  ghost?: ReactNode;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  peers: readonly MentionPeer[];
  everyone?: boolean;
}) {
  const value = props.value === undefined ? undefined : String(props.value).replace(/\r\n?/g, "\n");
  const [composing, setComposing] = useState(false);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const metrics = useRef({ line: 24, oneRow: 0 });
  const fittedHeight = useRef<number | null>(null);
  const fittedValue = useRef<string | null>(null);

  const followScroll = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    mirror.scrollTop = input.scrollTop;
    mirror.scrollLeft = input.scrollLeft;
  }, [inputRef]);

  const fitHeight = useCallback((mayShrink: boolean) => {
    const input = inputRef.current;
    if (!input) return;
    const { line, oneRow } = metrics.current;
    const tallest = line * MAX_LINES;
    const content = input.scrollHeight;
    if (content > input.clientHeight) {
      const next = Math.min(content, tallest);
      if (next !== fittedHeight.current) {
        input.style.height = `${next}px`;
        fittedHeight.current = next;
      }
      return;
    }
    if (!mayShrink || (fittedHeight.current !== null && fittedHeight.current <= oneRow + 0.5)) return;
    const scrollTop = input.scrollTop;
    input.style.height = "auto";
    const next = Math.min(input.scrollHeight, tallest);
    input.style.height = `${next}px`;
    fittedHeight.current = next;
    input.scrollTop = scrollTop;
  }, [inputRef]);

  const relayout = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    const style = getComputedStyle(input);
    const line = parseFloat(style.lineHeight) || 24;
    metrics.current = { line, oneRow: line + (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0) };
    for (const layer of [mirrorRef.current, ghostRef.current]) {
      if (!layer) continue;
      for (const property of [...TEXT_LAYOUT, ...BORDER_WIDTHS]) layer.style.setProperty(property, style.getPropertyValue(property));
    }
    fittedHeight.current = null;
    fitHeight(true);
    followScroll();
  }, [inputRef, fitHeight, followScroll]);

  const ghostShown = Boolean(ghost);
  useLayoutEffect(relayout, [props.className, ghostShown, relayout]);
  useLayoutEffect(() => {
    const now = value ?? "";
    const before = fittedValue.current;
    fittedValue.current = now;
    if (before === now) return;
    fitHeight(before === null || !onlyInserted(before, now));
    followScroll();
  }, [value, fitHeight, followScroll]);
  useLayoutEffect(() => {
    let width = inputRef.current?.clientWidth;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      const nextWidth = inputRef.current?.clientWidth;
      if (nextWidth === width) return;
      width = nextWidth;
      // WebKit reports a resize loop if rewrapping the text changes the observed height during delivery.
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        relayout();
      });
    });
    if (inputRef.current) observer.observe(inputRef.current);
    const settings = new MutationObserver(relayout);
    settings.observe(document.documentElement, { attributes: true, attributeFilter: ROOT_TEXT_SETTINGS });
    return () => {
      observer.disconnect();
      settings.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [inputRef, relayout]);
  return <div data-composing={composing || undefined} data-ghost={ghostShown ? "" : undefined} className={cn("mention-editor relative min-w-0 flex-1 self-center", wrapperClassName)}>
    <div ref={mirrorRef} dir={props.dir} aria-hidden="true" className="mention-editor-mirror pointer-events-none absolute inset-0 overflow-x-hidden overflow-y-auto">
      <MentionText text={value ?? ""} peers={peers} everyone={everyone} />{"\n"}
    </div>
    {ghostShown ? <div ref={ghostRef} dir={props.dir} className="mention-editor-ghost pointer-events-none absolute inset-0 overflow-hidden">{ghost}</div> : null}
    <textarea {...props} value={value} ref={inputRef}
      onCompositionStart={(event) => { setComposing(true); props.onCompositionStart?.(event); }}
      onCompositionEnd={(event) => { setComposing(false); props.onCompositionEnd?.(event); }}
      onBlur={(event) => { setComposing(false); props.onBlur?.(event); }}
      onScroll={(event) => { followScroll(); props.onScroll?.(event); }} />
  </div>;
}
