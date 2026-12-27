import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";

import { t } from "@/lib/i18n";
import type { AppDocument } from "../../../shared/app";
import {
  designDoMessage, designEditMessage, designReadMessage, designToolsMessage, readDesignAnswer, readDesignEnded, readDesignState,
  type DesignAnswer, type DesignBoard, type DesignCommand, type DesignRead, type DesignState,
} from "../../../shared/app-frame/design";
import { randomUuid } from "@/lib/random-uuid";
import { savePageEdits } from "./app-api";
import type { AppFrameHandle } from "./AppFrame";
import { pageOf, playable, sameBoards, withBoards } from "./design-files";

const SAVE_AFTER_MS = 1_200;
const ANSWER_MS = 20_000;

export type DesignSaving = { state: "idle" | "saving" | "saved" } | { state: "failed"; reason: string; /** The bot has sent a newer version meanwhile. */ stale: boolean };

export interface PageDesign {
  /** The document to show: the one being edited stays put while its saves arrive as new versions. */
  doc: AppDocument;
  phase: "off" | "opening" | "on";
  state: DesignState | null;
  saving: DesignSaving;
  failed: boolean;
  /** The page's scripts drew its designs, so hand edits can only be kept in a still copy. */
  drawn: boolean;
  /** `still`: edit such a page all the same, as a still copy. */
  start(still?: boolean): Promise<void>;
  /** Saves now what would be saved in a moment. */
  flush(): Promise<boolean>;
  /** Drops what could not be saved and shows the bot's newer version. */
  release(): void;
  /** The page as it stands, edits and all, to try out. */
  snapshot(): Promise<AppDocument>;
  /** The page's HTML as it stands. */
  html(): Promise<string>;
  /** Saves what is left to save and stops. False when that failed: the edits stay on screen. */
  finish(): Promise<boolean>;
  retry(): void;
  run(command: DesignCommand): void;
  /** The artboards, without the notes and drawings. */
  boards(): Promise<DesignBoard[]>;
  read<W extends DesignRead["what"]>(read: Extract<DesignRead, { what: W }>): Promise<Extract<DesignAnswer, { what: W }>>;
}

export function usePageDesign(args: { handle: MutableRefObject<AppFrameHandle | null>; doc: AppDocument; threadId: string; ended(): void }): PageDesign {
  const [held, setHeld] = useState<AppDocument | null>(null);
  const [phase, setPhase] = useState<PageDesign["phase"]>("off");
  const [state, setState] = useState<DesignState | null>(null);
  const [saving, setSaving] = useState<DesignSaving>({ state: "idle" });
  const [failed, setFailed] = useState<AppDocument | null>(null);
  const [drawn, setDrawn] = useState<AppDocument | null>(null);
  const latest = useRef(args);
  latest.current = args;
  const tooled = useRef<Window | null>(null);
  const session = useRef<{ doc: AppDocument; source: Document | null; amend?: number; seen: number; saved: number; timer?: ReturnType<typeof setTimeout>; busy?: Promise<boolean> } | null>(null);
  const frame = useCallback(() => latest.current.handle.current?.iframe?.contentWindow ?? null, []);

  const tools = useCallback(async () => {
    const target = frame();
    if (!target) throw new Error("no page");
    if (tooled.current === target) return target;
    const { default: source } = await import("./design-editor.js?raw");
    target.postMessage(designToolsMessage(source), "*");
    tooled.current = target;
    return target;
  }, [frame]);

  const read = useCallback(async (asked: DesignRead) => {
    const target = await tools();
    const id = randomUuid();
    return new Promise<never>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); window.removeEventListener("message", heard); };
      const timer = setTimeout(() => { stop(); reject(new Error("the page did not answer")); }, ANSWER_MS);
      const heard = (event: MessageEvent) => {
        const answer = readDesignAnswer(event, target, id);
        if (!answer) return;
        stop();
        if (answer.what === asked.what) resolve(answer as never);
        else reject(new Error("the page could not answer"));
      };
      window.addEventListener("message", heard);
      target.postMessage(designReadMessage(id, asked), "*");
    });
  }, [tools]) as PageDesign["read"];

  const newer = useCallback((open: NonNullable<typeof session.current>) => latest.current.doc.rev > (open.amend ?? open.doc.rev), []);
  const save = useCallback((): Promise<boolean> => {
    const open = session.current;
    if (!open) return Promise.resolve(true);
    clearTimeout(open.timer);
    // One save at a time, and what changed meanwhile goes with the next.
    if (open.busy) return open.busy.then((ok) => (ok ? save() : false));
    if (open.seen === open.saved) return Promise.resolve(true);
    const run = async (): Promise<boolean> => {
      setSaving({ state: "saving" });
      try {
        const answer = await read({ what: "boards", ...(open.source ? {} : { whole: true }) });
        const html = open.source ? withBoards(open.source, answer) : answer.page;
        if (!html || !answer.boards.length) throw new Error();
        const changes = open.source ? answer.changes : [...answer.changes.slice(0, 59), "this version is a still copy: the scripts that drew the designs are not in it"];
        const { rev } = await savePageEdits({ threadId: latest.current.threadId, messageId: open.doc.messageId, rev: open.doc.rev, ...(open.amend === undefined ? {} : { amend: open.amend }), html, changes });
        open.amend = rev;
        open.saved = answer.revision;
        open.seen = Math.max(open.seen, answer.revision);
        setSaving({ state: "saved" });
        return true;
      } catch (error) {
        setSaving({ state: "failed", reason: error instanceof Error ? error.message : "", stale: newer(open) });
        return false;
      }
    };
    const busy = run().finally(() => { if (open.busy === busy) open.busy = undefined; });
    open.busy = busy;
    return busy;
  }, [read, newer]);

  const close = useCallback(() => {
    clearTimeout(session.current?.timer);
    session.current = null;
    frame()?.postMessage(designEditMessage(false), "*");
    setPhase("off");
    setState(null);
    setSaving({ state: "idle" });
    setHeld(null);
  }, [frame]);

  const flush = useCallback(async () => {
    const open = session.current;
    if (!open) return true;
    // Words still being typed become a change as the page answers.
    try { open.seen = (await read({ what: "boards" })).revision; } catch { /* a page that no longer answers has nothing more to give */ }
    return save();
  }, [read, save]);
  const finish = useCallback(async () => {
    const open = session.current;
    if (!open) return true;
    if (!(await flush())) return false;
    if (session.current === open) close();
    return true;
  }, [flush, close]);

  const start = useCallback(async (still = false) => {
    if (session.current) return;
    const { doc } = latest.current;
    setFailed(null);
    setPhase("opening");
    setHeld(doc);
    try {
      const shown = await read({ what: "boards" });
      if (!shown.boards.length) throw new Error("no artboards");
      const source = pageOf(doc.srcdoc);
      const same = sameBoards(source, shown);
      if (!same && !still) {
        setDrawn(doc);
        setPhase("off");
        setHeld(null);
        return;
      }
      session.current = { doc, source: same ? source : null, seen: 0, saved: 0 };
      frame()?.postMessage(designEditMessage(true), "*");
      setPhase("on");
    } catch {
      setFailed(doc);
      setPhase("off");
      setHeld(null);
    }
  }, [read, frame]);

  useEffect(() => {
    if (phase !== "on") return;
    const heard = (event: MessageEvent) => {
      const target = frame();
      if (readDesignEnded(event, target)) return latest.current.ended();
      const next = readDesignState(event, target);
      const open = session.current;
      if (!next || !open) return;
      setState(next);
      if (next.revision === open.seen) return;
      open.seen = next.revision;
      clearTimeout(open.timer);
      open.timer = setTimeout(() => void save(), SAVE_AFTER_MS);
    };
    window.addEventListener("message", heard);
    return () => window.removeEventListener("message", heard);
  }, [phase, frame, save]);
  // The bot replaced the page: once nothing of the person's is left to save, its version takes the canvas.
  useEffect(() => {
    const settle = async () => {
      const open = session.current;
      if (!open || !newer(open)) return;
      await open.busy;
      if (session.current !== open || !newer(open)) return;
      if (open.seen !== open.saved && !(await save())) return;
      if (session.current === open && newer(open)) close();
    };
    void settle();
  }, [args.doc, newer, save, close]);
  // The person turns from the page to the chat: their next message must find the edits saved.
  useEffect(() => {
    if (phase !== "on") return;
    const inside = () => document.activeElement === latest.current.handle.current?.iframe;
    let was = inside();
    // Focus entering a frame blurs this window and says nothing else.
    const entered = () => { if (inside()) was = true; };
    const turned = () => {
      if (!was || inside()) return;
      was = false;
      void flush();
    };
    window.addEventListener("blur", entered);
    document.addEventListener("focusin", turned);
    return () => {
      window.removeEventListener("blur", entered);
      document.removeEventListener("focusin", turned);
    };
  }, [phase, flush]);
  useEffect(() => () => {
    clearTimeout(session.current?.timer);
    session.current = null;
  }, []);

  const run = useCallback((command: DesignCommand) => frame()?.postMessage(designDoMessage(command), "*"), [frame]);
  const boards = useCallback(async () => (await read({ what: "boards" })).boards.filter((board) => board.kind === "artboard"), [read]);
  const html = useCallback(async () => {
    const open = session.current;
    const answer = await read({ what: "boards", ...(open?.source ? {} : { whole: true }) });
    return open?.source ? withBoards(open.source, answer) : answer.page ?? "";
  }, [read]);
  const snapshot = useCallback(async (): Promise<AppDocument> => {
    const open = session.current;
    if (!open?.source) return latest.current.doc;
    return { ...open.doc, srcdoc: playable(open.doc.srcdoc, await read({ what: "boards" })) };
  }, [read]);
  const doc = held ?? args.doc;
  return { doc, phase, state, saving, failed: failed === doc, drawn: drawn === doc, start, finish, flush, release: close, snapshot, html, retry: () => void save(), run, boards, read };
}

export const savingWords = (saving: DesignSaving): string =>
  saving.state === "saving" ? t("design.saving") : saving.state === "saved" ? t("design.saved") : "";
