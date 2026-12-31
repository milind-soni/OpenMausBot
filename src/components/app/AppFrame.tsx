import { useLayoutEffect, useRef, type MutableRefObject } from "react";
import { useStoreActions } from "@/state/store-select";
import { subscribeTheme } from "@/lib/theme/runtime";
import { appVersion, openExternalLink } from "@/lib/app-links";

import type { AppBlockedReason, AppDocument } from "../../../shared/app";
import { PAGE_RPC_METHODS, RPC_HOST_REFUSED, type JsonRpcError } from "../../../shared/app-frame/bridge";
import { callAppRpc, newAppSendId, postAppContext, sendAppMessage } from "./app-api";
import { mountAppFrame, type AppSelection } from "./app-frame-host";
import { appHostContext, appMaxHeight, appThemeContext } from "./app-host-context";

export interface AppFrameHandle {
  teardown(): Promise<void>;
  /** The frame's element, for a host that speaks to the page beside the bridge (the preview's point mode). */
  iframe?: HTMLIFrameElement;
}

export type AppFrameProblem =
  | { kind: "sign-in"; server: string }
  | { kind: "offline" }
  | { kind: "blocked"; reason: AppBlockedReason; text?: string };

export interface AppFrameProps {
  doc: AppDocument;
  botId: string;
  threadId: string;
  title: string;
  height: number;
  handle: MutableRefObject<AppFrameHandle | null>;
  onHeight(height: number): void;
  onProblem(problem: AppFrameProblem | null): void;
  /** ui/notifications/request-teardown */
  onTeardownRequested(): void;
  /** Fill the container instead of sizing to the page (a page in full screen). */
  fill?: boolean;
  /** The tallest the frame grows to its content, under the window's own limit. */
  maxHeight?: number;
  /** The page sits in the reply: it grows to maxHeight whatever the window's size, on the chat's background. */
  fit?: boolean;
  /** Text the person selected in the page, in window coordinates, or null once it is gone. */
  onSelection?(selection: AppSelection | null): void;
  /** Whether the page, as rendered, opens with a heading of its own; null while it is still drawing itself. */
  onHeading?(heading: boolean | null): void;
  /** Takes the page's message instead of sending it. */
  onDraft?(text: string): void;
  /** Paints on the chat's ground like a page in the reply, though it fills its container (the page's pane). */
  onChat?: boolean;
  /** The frame's document has loaded; `speaks` says whether its View has started talking (and will say its size). */
  onLoaded?(speaks: () => boolean): void;
  /** The person clicked the page somewhere that is not one of its own controls: open it bigger. */
  onOpen?(): void;
  /** Escape pressed inside the page. */
  onEscape?(): void;
  /** Why the page's data and state calls can't be answered here (a saved app whose chat is gone): they fail with it. */
  pageRefusal?: string;
}

const refusal = (message: string): JsonRpcError => ({ code: RPC_HOST_REFUSED, message });

export function AppFrame(props: AppFrameProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const { flushBotPatches } = useStoreActions();
  // Callbacks change every render; the frame lives across renders.
  const latest = useRef({ ...props, flushBotPatches });
  latest.current = { ...props, flushBotPatches };
  const { doc, botId, threadId, fill, fit } = props;
  const onChat = Boolean(fit || props.onChat);

  useLayoutEffect(() => {
    const container = box.current;
    if (!container) return;
    const messageId = doc.messageId;
    const cap = () => Math.min(fit ? Infinity : appMaxHeight(), latest.current.maxHeight ?? Infinity);
    let maxHeight = cap();
    const host = mountAppFrame({
      container,
      doc,
      title: latest.current.title,
      height: latest.current.height,
      hostContext: appHostContext({ width: container.clientWidth || 600, maxHeight, ...(onChat ? { onChat: true } : {}) }),
      hostVersion: appVersion(),
      ...(import.meta.env?.DEV ? { log: (params: unknown) => console.info("[app]", params) } : {}),
      ...(fill ? { fill: true } : {}),
      onSelection: (selection) => latest.current.onSelection?.(selection),
      onHeading: (heading) => latest.current.onHeading?.(heading),
      onOpen: () => latest.current.onOpen?.(),
      onEscape: () => latest.current.onEscape?.(),
      adapter: {
        async callRpc(method, params) {
          const refused = latest.current.pageRefusal;
          if (refused && (PAGE_RPC_METHODS as readonly string[]).includes(method)) throw refusal(refused);
          const outcome = await callAppRpc({ botId, threadId, messageId, method, params });
          if (outcome.ok) return outcome.result;
          if (outcome.signIn) {
            latest.current.onProblem({ kind: "sign-in", server: outcome.signIn.server });
            throw refusal("Sign-in needed");
          }
          if (outcome.blocked) latest.current.onProblem({ kind: "blocked", ...outcome.blocked });
          else if (outcome.status === 0) latest.current.onProblem({ kind: "offline" });
          throw outcome.error;
        },
        async sendMessage(text) {
          const draft = latest.current.onDraft;
          if (draft) return draft(text);
          // A bot setting just changed is saved before the message starts a turn.
          await latest.current.flushBotPatches(botId);
          await sendAppMessage({ botId, threadId, messageId, text, sendId: newAppSendId() });
        },
        openLink: (url) => openExternalLink(url),
        setContext: (update) => postAppContext({ botId, threadId, messageId, update }),
        resize: (height) => latest.current.onHeight(height),
        teardownRequested: () => latest.current.onTeardownRequested(),
      },
    });
    latest.current.handle.current = { teardown: () => host.teardown(), iframe: host.iframe };

    // A skin, or a custom theme worn or edited, restyles the page where it stands.
    const restyle = () => host.contextChanged(appThemeContext(undefined, onChat));
    const skin = typeof MutationObserver === "undefined" ? null : new MutationObserver(restyle);
    skin?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin", "data-theme"] });
    const offTheme = subscribeTheme(restyle);
    const loaded = () => latest.current.onLoaded?.(() => host.initialized());
    host.iframe.addEventListener("load", loaded);
    let width = Math.round(container.clientWidth);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      timer = undefined;
      const nextWidth = Math.round(container.clientWidth);
      const nextMax = cap();
      if (nextWidth <= 0 || (nextWidth === width && nextMax === maxHeight)) return;
      width = nextWidth;
      maxHeight = nextMax;
      host.contextChanged({ containerDimensions: { width, maxHeight } });
    };
    const later = () => { if (timer === undefined) timer = setTimeout(measure, 150); };
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    sized?.observe(container);
    window.addEventListener("resize", later);

    return () => {
      skin?.disconnect();
      offTheme();
      host.iframe.removeEventListener("load", loaded);
      sized?.disconnect();
      window.removeEventListener("resize", later);
      if (timer !== undefined) clearTimeout(timer);
      if (latest.current.handle.current) latest.current.handle.current = null;
      latest.current.onSelection?.(null);
      // The row is going: the frame waits out the View's teardown somewhere hidden.
      host.retire();
    };
    // A new document is a new frame; nothing else remounts it.
  }, [doc, botId, threadId, fill, fit, onChat]);

  return <div ref={box} data-app-frame-box className={fill ? "h-full w-full" : "w-full"} />;
}
