import { useEffect, useRef, useState } from "react";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { keyEntry } from "./key-catalog";
import { saveKey } from "./key-save";

type Answer = { state: "none" } | { state: "waiting"; url: string } | { state: "linked"; key: string } | { state: "timedOut" } | { state: "refused"; reason: string };
type Phase = { kind: "idle" } | { kind: "waiting" } | { kind: "saving" } | { kind: "done" } | { kind: "timedOut" } | { kind: "refused"; reason: string } | { kind: "failed"; reason: string };

const POLL_MS = 3_000;
const SIGN_IN = "/api/connectors/composio-sign-in";

/** Beside the Composio key: the browser sign-in Composio's own CLI uses, which fetches the person's personal key and saves
 * it exactly as a pasted one. Not offered where a personal key isn't (a server several people share). */
export function ComposioSignIn() {
  const config = useStoreSelector((s) => ({ personal: s.config?.composio?.personal, off: s.config?.composio?.personalKeysOff, configured: s.config?.composio?.configured }), sameFields);
  const dispatch = useStoreDispatch();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    generation.current += 1;
    if (timer.current) clearTimeout(timer.current);
  }, []);

  if (config.off) return null;
  const inUse = config.personal && !config.personal.choose;
  if (inUse && phase.kind !== "done") return null;

  const poll = (mine: number) => {
    timer.current = setTimeout(() => {
      void api(SIGN_IN).then(async (answer: Answer) => {
        if (mine !== generation.current) return;
        if (answer.state === "waiting") return poll(mine);
        if (answer.state === "timedOut") return setPhase({ kind: "timedOut" });
        if (answer.state === "refused") return setPhase({ kind: "refused", reason: answer.reason });
        if (answer.state !== "linked") return setPhase({ kind: "idle" });
        setPhase({ kind: "saving" });
        const status = await saveKey(keyEntry("composio").target!, answer.key, config.configured !== true);
        if (mine !== generation.current) return;
        dispatch({ type: "configStatus", config: status });
        setPhase({ kind: "done" });
      }).catch((cause: unknown) => {
        if (mine === generation.current) setPhase({ kind: "failed", reason: cause instanceof Error ? cause.message : String(cause) });
      });
    }, POLL_MS);
  };

  const start = async () => {
    const mine = ++generation.current;
    const launch = reserveConnectionPage();
    setPhase({ kind: "waiting" });
    try {
      const answer: Answer = await api(SIGN_IN, { method: "POST" });
      if (mine !== generation.current || answer.state !== "waiting") return launch.cancel();
      if (!await launch.open(answer.url)) launch.cancel();
      poll(mine);
    } catch (cause) {
      launch.cancel();
      if (mine === generation.current) setPhase({ kind: "failed", reason: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const cancel = () => {
    generation.current += 1;
    if (timer.current) clearTimeout(timer.current);
    setPhase({ kind: "idle" });
    void api(SIGN_IN, { method: "DELETE" }).catch(() => undefined);
  };

  const line = phase.kind === "waiting" ? t("keys.composio.signIn.waiting")
    : phase.kind === "saving" ? t("keys.composio.signIn.saving")
      : phase.kind === "done" ? t("keys.composio.signIn.done", { org: config.personal?.orgName || "Composio" })
        : phase.kind === "timedOut" ? t("keys.composio.signIn.timedOut")
          : phase.kind === "refused" ? t("keys.composio.signIn.refused", { reason: phase.reason })
            : phase.kind === "failed" ? t("keys.composio.signIn.failed", { reason: phase.reason })
              : null;
  const trouble = phase.kind === "timedOut" || phase.kind === "refused" || phase.kind === "failed";

  return (
    <div data-composio-sign-in={phase.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] leading-4">
      {phase.kind === "waiting" || phase.kind === "saving" ? (
        <button type="button" data-composio-sign-in-cancel className="settings-quiet cursor-pointer" disabled={phase.kind === "saving"} onClick={cancel}>{t("common.cancel")}</button>
      ) : phase.kind !== "done" ? (
        <button type="button" data-composio-sign-in-start className="ui-button" onClick={() => void start()}>{t("keys.composio.signIn.button")}</button>
      ) : null}
      {line && <p role={trouble ? "alert" : "status"} className={`min-w-0 flex-1 ${trouble ? "text-danger" : "text-ink-secondary"}`}>{line}</p>}
    </div>
  );
}
