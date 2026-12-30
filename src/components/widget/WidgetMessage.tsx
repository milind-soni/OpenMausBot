import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { CircleAlert, X } from "lucide-react";
import type { Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreActions } from "@/state/store-select";
import { usePageOpener } from "@/lib/page-open";
import { phonePairingSettingsAction } from "@/lib/phone-pairing";
import { useShowThreads } from "@/lib/thread-preferences";
import { resolvedThreadTarget } from "@/lib/thread-target";
import { openThread } from "@/state/thread-navigation";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { localizedCard } from "@/lib/widget-text";
import { useAdvancedMode } from "@/lib/interface-mode";
import {
  PHONE_PAIRING_ACTION, widgetActions, widgetFields, widgetInitialValues, widgetScope, widgetString, type WidgetField, type WidgetNode, type WidgetOther, type WidgetPayload,
  type WidgetSettled, type WidgetValues,
} from "../../../shared/widget";
import { ASK_QUIET_BUTTON, AskSettledLine, returnFocusToComposer } from "../AskCard";
import { plainBotBubble } from "../chat-bubble";
import { WidgetBody } from "./WidgetBody";
import { WIDGET_COMPACT_BELOW, widgetActionUrl, widgetThreadTarget, WidgetButton, WidgetFormProvider, WidgetGlyph, type WidgetForm } from "./WidgetControls";
import { kids } from "./widget-style";
import { newWidgetSendId, sendWidgetAction, type WidgetSendResult } from "./widget-send";

const WIDTH: Record<string, string> = { sm: "max-w-[360px]", md: "max-w-[440px]", lg: "max-w-[600px] team-look:max-w-[560px]", full: "max-w-[600px] team-look:max-w-[560px]" };
const SURFACE = "w-full overflow-hidden rounded-2xl bg-composer ring-1 ring-composer-ring transition-opacity";
const SENT_MS = 1600;

function labelledFields(node: WidgetNode, into = new Set<string>()): Set<string> {
  if (node.type === "Label" && typeof node.fieldName === "string") into.add(node.fieldName);
  for (const child of kids(node)) labelledFields(child, into);
  return into;
}

const WORDS = new Set(["Text", "Title", "Caption", "Markdown"]);
const linesOf = (node: WidgetNode): string[] => [...(WORDS.has(node.type) ? [widgetString(node, "value") ?? ""] : []), ...kids(node).flatMap(linesOf)];

/** What outlives a card's change: whether it was pressed here, and whether the keyboard was in it as it went. */
interface Stay { pressed: boolean; focused: boolean }

function isEmpty(field: WidgetField, values: WidgetValues, other: WidgetOther): boolean {
  if (Object.hasOwn(other, field.name)) return !other[field.name]!.trim();
  const value = values[field.name];
  return field.type === "Checkbox" ? value !== true : typeof value !== "string" || !value.trim();
}

export function WidgetMessage({ botId, groupId, threadId, message, viewOnly }: { botId: string; groupId?: string; threadId?: string; message: Message; viewOnly?: boolean }) {
  const simple = !useAdvancedMode();
  const serverCard = (message as { serverCard?: true }).serverCard === true;
  const locale = activeLocale();
  const payload = useMemo(() => (message.widget?.root ? localizedCard(message.widget, serverCard, locale) : message.widget), [message.widget, serverCard, locale]);
  const stay = useRef<Stay>({ pressed: false, focused: false });
  const news = useNews(payload, stay);
  if (!payload?.root || typeof payload.root !== "object" || typeof payload.root.type !== "string") {
    return message.text
      ? <div data-chat-bubble={simple ? "simple" : ""} className={plainBotBubble(simple)}>{message.text}</div>
      : null;
  }
  // Replacing a widget renumbers node ids, so a new revision remounts the card. Outside it, the live region is there before its words are.
  return (
    <>
      <WidgetCard key={payload.rev ?? 0} botId={botId} groupId={groupId} threadId={threadId} messageId={message.id} payload={payload} viewOnly={viewOnly === true} stay={stay} />
      <span role="status" className="sr-only">{news}</span>
    </>
  );
}

/** What is new in a card since the person pressed something in it. */
function useNews(payload: WidgetPayload | undefined, stay: RefObject<Stay>): string {
  const [news, setNews] = useState("");
  const shown = useRef(payload);
  useEffect(() => {
    const before = shown.current;
    shown.current = payload;
    if (!payload?.root || !before?.root || payload.rev === before.rev || !stay.current.pressed) return;
    const old = linesOf(before.root);
    setNews(linesOf(payload.root).filter((line) => !old.includes(line)).join(" "));
  }, [payload, stay]);
  return news;
}

function WidgetCard({ botId, groupId, threadId, messageId, payload, viewOnly, stay }: { botId: string; groupId?: string; threadId?: string; messageId: string; payload: WidgetPayload; viewOnly: boolean; stay: RefObject<Stay> }) {
  const root = payload.root;
  const store = useStoreRef();
  const { flushBotPatches } = useStoreActions();
  const showThreads = useShowThreads();
  const openPage = usePageOpener();
  const [settledHere, setSettledHere] = useState<WidgetSettled>();
  /**
   * Once the row has spoken since this card's last press, only the row decides, whichever of the patch frame and the
   * POST answer lands first.
   */
  const [rowSpoke, setRowSpoke] = useState(false);
  if (payload.settled !== undefined && !rowSpoke) setRowSpoke(true);
  const settled = payload.settled ?? (rowSpoke ? undefined : settledHere);
  const isSettled = settled !== undefined;
  const uid = useId();
  const frame = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  const watch = useCallback((element: HTMLDivElement | null) => {
    frame.current = element;
    if (!element) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width > 0) setCompact(width < WIDGET_COMPACT_BELOW);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (stay.current.focused) frame.current?.focus({ preventScroll: true });
    stay.current.focused = false;
    const kept = stay.current;
    // Runs before the old card leaves the page.
    return () => { kept.focused = frame.current?.contains(document.activeElement) ?? false; };
  }, [stay]);
  const [edits, setEdits] = useState<WidgetValues>({});
  const [otherEdits, setOtherEdits] = useState<WidgetOther>({});
  const [pending, setPending] = useState<string>();
  const [sent, setSent] = useState<string>();
  const [problem, setProblem] = useState<{ text: string; field?: string }>();
  const [details, setDetails] = useState(false);
  const [imagesAllowed, setImagesAllowed] = useState(false);
  /** A press that got no answer goes again under the same sendId, so the server counts it once. */
  const retry = useRef<{ key: string; sendId: string }>(undefined);
  const answering = useRef(false);
  /** Set as the send starts, not on the next render: two presses in one tick are one press. */
  const sendingNow = useRef(false);
  const mounted = useRef(true);
  const sentTimer = useRef<number>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(sentTimer.current);
    };
  }, []);
  useEffect(() => {
    if (!isSettled) return;
    setPending(undefined);
    if (!answering.current) return;
    answering.current = false;
    returnFocusToComposer();
  }, [isSettled]);

  const actions = useMemo(() => new Map(widgetActions(root).map((entry) => [entry.ref, entry])), [root]);
  const fields = useMemo(() => new Map(widgetFields(root).map((field) => [field.name, field])), [root]);
  const labelled = useMemo(() => labelledFields(root), [root]);
  const values = useMemo(() => ({ ...widgetInitialValues(root), ...edits, ...settled?.values }), [root, edits, settled]);
  const other = settled ? settled.other ?? {} : otherEdits;

  const press = (ref: string) => {
    const entry = actions.get(ref);
    if (!entry || sendingNow.current || pending !== undefined) return;
    if (entry.client) {
      if (entry.action.type === PHONE_PAIRING_ACTION) store.dispatch(phonePairingSettingsAction());
      const url = widgetActionUrl(entry);
      if (url) openPage(url);
      const current = store.state();
      const target = resolvedThreadTarget(widgetThreadTarget(entry), current);
      if (target) openThread(store.dispatch, target, current, showThreads);
      return;
    }
    if (settled || viewOnly) return;
    let sending: WidgetValues | undefined;
    let sendingOther: WidgetOther | undefined;
    if (entry.tone !== "cancel") {
      const scope = widgetFields(widgetScope(root, ref), root);
      const empty = entry.tone ? scope.find((field) => field.node.required === true && isEmpty(field, values, other)) : undefined;
      if (empty) {
        setProblem({ text: t("widget.required", { label: empty.label }), field: empty.name });
        const where = Object.hasOwn(other, empty.name) ? "data-widget-other" : "data-widget-field";
        frame.current?.querySelector<HTMLElement>(`[${where}="${empty.name}"]`)?.focus();
        return;
      }
      const typed = scope.filter((field) => Object.hasOwn(other, field.name) && other[field.name]!.trim());
      sending = Object.fromEntries(scope.map((field) => [field.name, Object.hasOwn(other, field.name) ? "" : values[field.name] ?? (field.type === "Checkbox" ? false : "")]));
      if (typed.length) sendingOther = Object.fromEntries(typed.map((field) => [field.name, other[field.name]!]));
    }
    const key = `${ref}\n${JSON.stringify(sending ?? null)}\n${JSON.stringify(sendingOther ?? null)}`;
    const sendId = retry.current?.key === key ? retry.current.sendId : newWidgetSendId();
    retry.current = { key, sendId };
    sendingNow.current = true;
    stay.current.pressed = true;
    answering.current = entry.tone !== undefined;
    setRowSpoke(false);
    setSettledHere(undefined);
    setProblem(undefined);
    setSent(undefined);
    setPending(ref);
    // Pending bot settings save before the press starts a turn; if that save fails, nothing is posted.
    const saved: Promise<unknown> = Promise.resolve().then(() => flushBotPatches(botId));
    const unsaved = (): WidgetSendResult => ({ ok: false, refused: false });
    void saved.then(() => sendWidgetAction({ botId, groupId, threadId, messageId, ref, rev: payload.rev ?? 0, values: sending, other: sendingOther, sendId }), unsaved).then((result) => {
      sendingNow.current = false;
      if (!mounted.current) return;
      if (!result.ok) {
        if (result.refused) retry.current = undefined;
        answering.current = false;
        setPending(undefined);
        setProblem({ text: result.error ?? t("widget.sendFailed") });
        return;
      }
      retry.current = undefined;
      if (entry.tone) {
        setSettledHere({ ref, label: entry.label, tone: entry.tone, at: Date.now(), sendId, ...(sending ? { values: sending } : {}), ...(sendingOther ? { other: sendingOther } : {}) });
        return;
      }
      setPending(undefined);
      setSent(ref);
      window.clearTimeout(sentTimer.current);
      sentTimer.current = window.setTimeout(() => mounted.current && setSent(undefined), SENT_MS);
    });
  };

  const errorId = `${uid}-problem`;
  const title = widgetString(root, "title");
  const caption = widgetString(root, "caption");
  const meta = widgetString(root, "meta");
  const status = root.status && typeof root.status === "object" ? root.status as { text?: unknown; icon?: unknown } : {};
  const statusText = typeof status.text === "string" ? status.text : undefined;
  const headed = Boolean(title || caption || meta || statusText);
  const name = title ?? statusText ?? t("widget.aria.card");
  const form: WidgetForm = {
    uid,
    values,
    setValue: (name, value) => {
      setEdits((current) => ({ ...current, [name]: value }));
      setOtherEdits(({ [name]: _dropped, ...rest }) => rest);
      if (problem?.field === name) setProblem(undefined);
    },
    other,
    chooseOther: (name) => {
      setEdits((current) => ({ ...current, [name]: "" }));
      setOtherEdits((current) => ({ ...current, [name]: current[name] ?? "" }));
      if (problem?.field === name) setProblem(undefined);
    },
    setOther: (name, text) => {
      setOtherEdits((current) => ({ ...current, [name]: text }));
      if (problem?.field === name) setProblem(undefined);
    },
    locked: isSettled || pending !== undefined || viewOnly,
    invalid: problem?.field,
    errorId,
    fields,
    actions,
    pendingRef: pending,
    sentRef: sent,
    press,
    imagesAllowed,
    allowImages: () => setImagesAllowed(true),
    labelled,
    compact,
    name: title ?? statusText ?? "",
  };
  const confirm = actions.get("confirm");
  const cancel = actions.get("cancel");

  const card = (
    <WidgetFormProvider value={form}>
      <div
        ref={watch}
        role="group"
        tabIndex={-1}
        aria-label={name}
        aria-busy={pending !== undefined || undefined}
        data-widget={messageId}
        data-widget-state={settled ? "settled" : viewOnly ? "view-only" : pending !== undefined ? "sending" : "live"}
        data-widget-compact={compact || undefined}
        className={cn("w-full rounded-2xl text-start", WIDTH[widgetString(root, "size") ?? "lg"] ?? WIDTH.lg)}
      >
        <div className={cn(SURFACE, pending !== undefined && "opacity-[0.55]")}>
          {headed && (
            <div className={cn("flex items-start gap-3 px-4 pt-3.5", kids(root).length ? "pb-3" : "pb-3.5")}>
              <div className="min-w-0 flex-1">
                {statusText && (
                  <p className={cn("flex items-center gap-1.5 text-[13px] font-semibold leading-[18px] text-accent-text", (title || caption) && "mb-1")}>
                    {typeof status.icon === "string" && <WidgetGlyph name={status.icon} size={14} />}
                    <bdi dir="auto" className="min-w-0 truncate">{statusText}</bdi>
                  </p>
                )}
                {title && <div title={title} className="truncate text-[15px] font-semibold leading-6 text-ink"><bdi dir="auto">{title}</bdi></div>}
                {caption && <div dir="auto" className="mt-0.5 text-[13px] leading-snug text-ink-secondary">{caption}</div>}
              </div>
              {meta && <span dir="auto" className="mt-1 shrink-0 whitespace-nowrap text-[12px] leading-4 tabular-nums text-ink-tertiary">{meta}</span>}
            </div>
          )}
          <WidgetBody root={root} headed={headed} />
          {problem && (
            <div id={errorId} role="alert" className="mx-4 flex items-start gap-2 border-t border-ink/[0.12] pb-3.5 pt-3 text-[13px] leading-[18px] text-danger">
              <CircleAlert aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
              <span dir="auto" className="min-w-0 break-words">{problem.text}</span>
            </div>
          )}
        </div>
        {!settled && (confirm || cancel) && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {confirm && <WidgetButton actionRef="confirm" label={confirm.label} look="primary" />}
            {cancel && <WidgetButton actionRef="cancel" label={cancel.label} look="outline" />}
          </div>
        )}
        <span role="status" className="sr-only">{pending !== undefined ? t("widget.sending") : sent !== undefined ? t("widget.sent") : ""}</span>
      </div>
    </WidgetFormProvider>
  );

  if (!settled) return card;
  const detailsId = `${uid}-details`;
  return (
    <AskSettledLine
      ariaLabel={name}
      icon={settled.tone === "cancel" ? <X size={13} /> : undefined}
      action={(
        <button type="button" aria-expanded={details} aria-controls={detailsId} onClick={() => setDetails((open) => !open)} className={ASK_QUIET_BUTTON}>
          {details ? t("question.hideDetails") : t("question.details")}
        </button>
      )}
      detail={details && <div id={detailsId} className="mt-2">{card}</div>}
    >
      <span dir="auto">{settled.label}</span>
    </AskSettledLine>
  );
}
