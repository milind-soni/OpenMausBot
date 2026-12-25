import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";

import { appSwitchPatch, botAppScope } from "@/lib/bot-app-access";
import { cn } from "@/lib/cn";
import { openExternalLink } from "@/lib/app-links";
import { copyText } from "@/lib/copy-text";
import { githubSignIn, groupCode, isGithubDeviceUrl, spellCode, useGithubSignIn } from "@/lib/github-sign-in";
import { t } from "@/lib/i18n";
import { mcpServersOfBot, mcpSwitch, type McpServerSummary } from "@/lib/mcp-servers";
import type { Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { botsForApps } from "../AppGrantPrompt";
import { BotAvatar } from "../Avatar";
import { Switch } from "../SettingsPrimitives";
import { FIELD, FIELD_LABEL, ROW_NAME } from "./look";
import { Sheet } from "./Sheet";

const NOTE = "text-pretty text-[14px] leading-5 text-ink-tertiary";

/** A key for a server that has no sign-in to offer. It is sent once and never shown again. */
export function AppKeySheet({ app, shared, refused, onSave, onClose }: { app: string; shared: boolean; refused: boolean; onSave: (key: string) => Promise<string | null>; onClose: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(refused ? t("teamApps.key.refused", { app }) : null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  const save = () => {
    setBusy(true);
    setProblem(null);
    void onSave(key.trim()).then((failure) => { if (failure === null) onClose(); else { setBusy(false); setProblem(failure || t("teamApps.key.refused", { app })); } });
  };
  return (
    <Sheet title={t("teamApps.add.connect", { app })} onClose={onClose} data={{ "data-app-key": "" }}
      action={{ label: t(busy ? "teamApps.starting" : "connectors.action.connect"), disabled: busy || key.trim().length < 8, onPress: save }}>
      <label className="block">
        <span className={cn(FIELD_LABEL, "block")}>{t(shared ? "teamApps.key.label" : "teamApps.key.yours")}</span>
        <input ref={field} type="password" value={key} maxLength={512} autoComplete="off" onChange={(event) => setKey(event.target.value)} className={cn(FIELD, "mt-1")} />
      </label>
      <p role={problem ? "alert" : undefined} className={cn("mt-2 break-words ps-2 text-[13px] leading-5", problem ? "text-danger" : "text-ink-tertiary")}>
        {problem ?? t(shared ? "teamApps.key.sharedLine" : "teamApps.key.ownLine", { app })}</p>
    </Sheet>
  );
}

export type BotsTarget = { kind: "app"; id: string; label: string } | { kind: "mcp"; id: string; label: string };

/** Which bots may use one of the team's connections; each switch is saved as it is made. */
export function AppBotsSheet({ target, connected, servers, onClose }: { target: BotsTarget; connected: readonly string[]; servers: McpServerSummary[]; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const everyBot = useStoreSelector((state) => state.bots), instances = useStoreSelector((state) => state.instances);
  const bots = target.kind === "app" ? botsForApps(everyBot, instances) : everyBot.filter((bot) => !bot.hidden && !bot.defaultBot?.person);
  const usable = servers.filter((server) => server.enabled);
  const uses = (bot: Bot) => (target.kind === "app" ? botAppScope(bot, target.id) !== null : !bot.mcpServers || bot.mcpServers.includes(target.id));
  const flip = (bot: Bot) => {
    const patch = target.kind === "app" ? appSwitchPatch(bot, connected, target.id, !uses(bot)) : { mcpServers: mcpSwitch(mcpServersOfBot(usable, bot.id), bot.mcpServers, target.id) };
    dispatch({ type: "updateBot", botId: bot.id, patch });
  };
  return (
    <Sheet title={t("teamApps.bots.title", { app: target.label })} onClose={onClose} data={{ "data-app-bots": target.id }}>
      {bots.length ? (
        <ul className="-mx-[9px] flex max-h-[min(378px,52vh)] flex-col overflow-y-auto overscroll-contain">
          {bots.map((bot) => (
            <li key={bot.id} className="flex h-[54px] shrink-0 items-center gap-3 px-[9px]">
              <span className="-m-[3px] flex shrink-0"><BotAvatar bot={bot} size={42} animated={false} label="" /></span>
              <span dir="auto" className={cn(ROW_NAME, "min-w-0 flex-1")} title={bot.name}>{bot.name}</span>
              <Switch checked={uses(bot)} aria-label={t("botSettings.simple.appToggle", { name: bot.name, app: target.label })} onClick={() => flip(bot)} />
            </li>
          ))}
        </ul>
      ) : <p className={cn(NOTE, "text-center")}>{t("teamApps.bots.none")}</p>}
    </Sheet>
  );
}

/** What stops working for everyone before it is taken away. */
export function RemoveAppSheet({ app, title, action, line, onConfirm, onClose }: { app: string; title: string; action: string; line: string; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const confirm = () => {
    setBusy(true);
    void onConfirm().then(onClose, (error: unknown) => { setBusy(false); setProblem(error instanceof Error ? error.message : String(error)); });
  };
  return (
    <Sheet title={title} onClose={onClose} data={{ "data-app-remove": app }} action={{ label: action, disabled: busy, onPress: confirm }}>
      <p role={problem ? "alert" : undefined} className="text-pretty text-center text-[15px] leading-[22px] text-ink-secondary">{problem ?? line}</p>
    </Sheet>
  );
}

const LAST = { expired: "githubSignIn.last.expired", failed: "githubSignIn.last.failed", cancelled: "githubSignIn.last.cancelled" } as const;

/** GitHub's own sign-in: a code to type on github.com, or a pasted token where no sign-in can start. */
export function GithubSheet({ onClose }: { onClose: () => void }) {
  const store = githubSignIn, view = useGithubSignIn(store), status = view.status;
  const [token, setToken] = useState("");
  const asked = useRef(false);
  const state = status?.state;
  useEffect(() => {
    if (state === "signed-in") onClose();
    else if (!asked.current && (state === "signed-out" || state === "invalid")) { asked.current = true; void store.start(); }
  }, [state, store, onClose]);
  const leave = () => { if (state === "signing-in" || state === "installing") void store.cancel(); onClose(); };
  if (view.refused) {
    return (
      <Sheet title={t("githubSignIn.connectGithub")} onClose={leave} data={{ "data-github-sheet": "token" }}
        action={{ label: t("connectors.action.connect"), disabled: view.busy !== null || !token.trim(), onPress: () => { void store.saveToken(token.trim()); setToken(""); } }}>
        <label className="block">
          <span className={cn(FIELD_LABEL, "block")}>{t("githubSignIn.tokenLabel")}</span>
          <input type="password" value={token} autoComplete="off" placeholder={t("githubSignIn.tokenPlaceholder")} onChange={(event) => setToken(event.target.value)} className={cn(FIELD, "mt-1")} />
        </label>
        {view.error && <p role="alert" className="mt-2 ps-2 text-[13px] leading-5 text-danger">{t(view.error)}</p>}
      </Sheet>
    );
  }
  const signing = status?.state === "signing-in" ? status : null;
  const code = signing && groupCode(signing.code), page = signing && isGithubDeviceUrl(signing.verificationUrl) ? signing.verificationUrl : null;
  const last = status && !signing ? status.last : undefined;
  const ended = !signing && view.busy === null && asked.current && (state === "signed-out" || state === "invalid" || view.error !== null);
  return (
    <Sheet title={t("githubSignIn.connectGithub")} onClose={leave} data={{ "data-github-sheet": "code" }}
      action={ended ? { label: t("common.tryAgain"), onPress: () => void store.start() }
        : { label: t("teamApps.github.open"), disabled: !page, onPress: () => { if (code) void copyText(code); if (page) void openExternalLink(page); } }}>
      <div className="flex min-h-[92px] flex-col items-center justify-center gap-3 text-center">
        {code && <button type="button" aria-label={t("githubSignIn.codeAria", { code: spellCode(code) })} title={t("githubSignIn.copyCode")} onClick={() => void copyText(code)}
          className="flex items-center gap-3 rounded-xl px-3 py-1 font-mono text-[28px] leading-9 tracking-[0.1em] text-ink outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:outline-focus">{code}<Copy size={16} aria-hidden="true" className="text-ink-tertiary" /></button>}
        <p role="status" className={NOTE}>{t(code ? "githubSignIn.typeCode" : ended ? view.error ?? (last ? LAST[last.outcome] : "teamApps.notFinished") : "githubSignIn.preparing")}</p>
      </div>
    </Sheet>
  );
}
