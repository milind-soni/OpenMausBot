import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, X } from "lucide-react";
import { SETUP_DEFAULTS, type InstallInput, type InstallStep, type InstallView, type SshHost } from "../../../shared/server-setup.ts";
import { productName } from "@/lib/brand";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { MakeHomeConfirm } from "../MakeHomeLine";
import { SETTINGS_INPUT, SettingsField } from "../SettingsPrimitives";
import { CommandRow } from "./PairCodePanel";

const BODY = "text-[13px] leading-[18px] text-ink-secondary";
const OTHER = "\u0000other";

const STEP_KEYS: Record<InstallStep, LocaleKey> = {
  connect: "serverSetup.step.connect",
  check: "serverSetup.step.check",
  install: "serverSetup.step.install",
  start: "serverSetup.step.start",
  pair: "serverSetup.step.pair",
};
const DETAIL_KEYS = { node: "serverSetup.detail.node", package: "serverSetup.detail.package", wait: "serverSetup.detail.wait", kept: "serverSetup.detail.kept" } as const;

/** Each failure's two lines, what happened and what to do next, by the code main gave it. */
const FAILURES: Record<string, readonly [LocaleKey, LocaleKey]> = {
  "ssh-auth": ["serverSetup.fail.auth", "serverSetup.next.auth"],
  "ssh-hostKey": ["serverSetup.fail.hostKey", "serverSetup.next.hostKey"],
  "ssh-resolve": ["serverSetup.fail.resolve", "serverSetup.next.resolve"],
  "ssh-refused": ["serverSetup.fail.refused", "serverSetup.next.refused"],
  "ssh-unreachable": ["serverSetup.fail.unreachable", "serverSetup.next.unreachable"],
  "ssh-other": ["serverSetup.fail.ssh", "serverSetup.next.ssh"],
  "ssh-dropped": ["serverSetup.fail.dropped", "serverSetup.next.dropped"],
  busy: ["serverSetup.fail.busy", "serverSetup.next.busy"],
  newerMissing: ["serverSetup.fail.newerMissing", "serverSetup.next.newerMissing"],
  "machine-os": ["serverSetup.fail.os", "serverSetup.next.byHand"],
  "machine-arch": ["serverSetup.fail.arch", "serverSetup.next.byHand"],
  "machine-musl": ["serverSetup.fail.musl", "serverSetup.next.byHand"],
  "machine-systemd": ["serverSetup.fail.systemd", "serverSetup.next.byHand"],
  "machine-disk": ["serverSetup.fail.disk", "serverSetup.next.disk"],
  "machine-noexec": ["serverSetup.fail.noexec", "serverSetup.next.noexec"],
  "machine-fetch": ["serverSetup.fail.tools", "serverSetup.next.tools"],
  "machine-tools": ["serverSetup.fail.tools", "serverSetup.next.tools"],
  download: ["serverSetup.fail.download", "serverSetup.next.download"],
  checksum: ["serverSetup.fail.download", "serverSetup.next.download"],
  package: ["serverSetup.fail.package", "serverSetup.next.package"],
  folder: ["serverSetup.fail.folder", "serverSetup.next.folder"],
  unpack: ["serverSetup.fail.folder", "serverSetup.next.folder"],
  port: ["serverSetup.fail.port", "serverSetup.next.port"],
  service: ["serverSetup.fail.start", "serverSetup.next.retry"],
  start: ["serverSetup.fail.start", "serverSetup.next.retry"],
  rolledBack: ["serverSetup.fail.rolledBack", "serverSetup.next.retry"],
  tunnel: ["serverSetup.fail.tunnel", "serverSetup.next.retry"],
  protected: ["serverSetup.fail.protected", "serverSetup.next.byHand"],
  "target-empty": ["serverSetup.fail.target", "serverSetup.next.target"],
  "target-user": ["serverSetup.fail.target", "serverSetup.next.target"],
  "target-host": ["serverSetup.fail.target", "serverSetup.next.target"],
};
const GENERIC: readonly [LocaleKey, LocaleKey] = ["serverSetup.fail.generic", "serverSetup.next.retry"];
/** Failures only the by-hand path gets past: the page offers it beside Try again. */
const BY_HAND = new Set(["machine-os", "machine-arch", "machine-musl", "machine-systemd", "protected"]);

const hostOf = (target: string | undefined) => (target ?? "").replace(/^[^@]*@/, "");

/** What a person copies to ask for help: the step, the code and the machine's own words, never a code or token. */
export function setupDetails(view: InstallView, appVersion: string | null): string {
  const machine = view.machine ?? {};
  return [
    `${productName()} server setup`,
    `Machine: ${view.target ?? ""}`,
    `Step: ${view.failure?.step ?? ""}`,
    `Problem: ${view.failure?.code ?? ""}`,
    ...(machine.os ? [`System: ${machine.os} ${machine.arch ?? ""}${machine.diskMb ? `, ${machine.diskMb} MB free` : ""}`] : []),
    ...(view.failure?.detail ? [`Details: ${view.failure.detail}`] : []),
    ...(appVersion ? [`App: ${appVersion}`] : []),
  ].join("\n");
}

function StepMark({ state, n }: { state: InstallView["steps"][InstallStep]; n: number }) {
  return (
    <span aria-hidden="true" className={cn("flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium leading-none tabular-nums",
      state === "done" ? "bg-success" : state === "failed" ? "bg-danger text-danger-ink" : state === "running" ? "text-ink" : "shadow-[inset_0_0_0_1px_var(--settings-edge)] text-ink-tertiary")}>
      {state === "done" ? <Check size={12} strokeWidth={2.5} /> : state === "failed" ? <X size={12} strokeWidth={2.5} />
        : state === "running" ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" /> : n}
    </span>
  );
}

const STATE_WORD = { done: "serverSetup.state.done", failed: "serverSetup.state.failed", running: "serverSetup.state.running", waiting: "serverSetup.state.waiting" } as const;

/** The five steps as one quiet list: each one's mark, its name, and under the one at work what it is doing now. */
function Progress({ view, advanced, children }: { view: InstallView; advanced: boolean; children?: ReactNode }) {
  const machine = view.machine;
  const facts = machine?.os ? [machine.os === "Darwin" ? "macOS" : machine.os, machine.arch,
    ...(machine.diskMb ? [t("serverSetup.freeSpace", { size: machine.diskMb >= 10_240 ? `${Math.round(machine.diskMb / 1024)} GB` : `${machine.diskMb} MB` })] : []),
    ...(advanced ? [machine.node && machine.node !== "none" ? t("serverSetup.hasNode", { version: machine.node }) : t("serverSetup.noNode"), machine.docker ? t("serverSetup.hasDocker") : t("serverSetup.noDocker")] : []),
  ].filter(Boolean).join(" · ") : null;
  return (
    <ol data-setup-steps="" className="flex flex-col gap-3">
      {(Object.keys(STEP_KEYS) as InstallStep[]).map((step, index) => {
        const state = view.steps[step];
        return (
          <li key={step} data-setup-step={step} data-setup-state={state} className="flex gap-3">
            <StepMark state={state} n={index + 1} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className={cn("text-[13px] font-medium leading-5", state === "waiting" ? "text-ink-tertiary" : "text-ink")}>
                <span className="sr-only">{t(STATE_WORD[state])}: </span>{t(STEP_KEYS[step], { host: hostOf(view.target), app: productName() })}
              </span>
              {state === "running" && view.detail && <span role="status" className={BODY}>{t(DETAIL_KEYS[view.detail], { app: productName(), host: hostOf(view.target), version: view.machine?.installed ?? "" })}</span>}
              {step === "check" && state !== "waiting" && state !== "running" && facts && <span data-setup-machine="" className="text-[12px] leading-4 text-ink-tertiary">{facts}</span>}
              {state === "failed" && children}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function CopyDetails({ text }: { text: string }) {
  const { state, copy } = useCopyFeedback(text);
  return <button type="button" data-setup-copy="" className="settings-quiet cursor-pointer" onClick={copy}>
    {state === "copied" ? t("serverSetup.copied") : state === "failed" ? t("common.copyFailed") : t("serverSetup.copyDetails")}
  </button>;
}

/** The host picker: the ssh config's Host names, then another machine typed as user@address. */
function HostPicker({ hosts, chosen, onChoose, typed, onType, disabled }: { hosts: SshHost[] | null; chosen: string; onChoose: (name: string) => void; typed: string; onType: (value: string) => void; disabled: boolean }) {
  const labelId = useId();
  const typing = !hosts?.length || chosen === OTHER;
  const field = useRef<HTMLInputElement>(null);
  const rows = hosts ?? [];
  const pick = (name: string) => { onChoose(name); if (name === OTHER) window.setTimeout(() => field.current?.focus(), 0); };
  const move = (event: React.KeyboardEvent, index: number) => {
    const all = [...rows.map((host) => host.name), OTHER];
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const at = (next + all.length) % all.length;
    pick(all[at]!);
    (event.currentTarget.parentElement?.children[at] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-[13px] font-medium leading-[18px] text-ink">{t("serverSetup.machine")}</span>
      {rows.length > 0 && (
        <div role="radiogroup" aria-labelledby={labelId} data-setup-hosts="" className="-mx-2 flex max-h-64 flex-col overflow-y-auto">
          {[...rows.map((host) => ({ key: host.name, title: host.name, sub: host.hostname ? `${host.user ? `${host.user}@` : ""}${host.hostname}${host.port !== 22 ? `:${host.port}` : ""}` : null })),
            { key: OTHER, title: t("serverSetup.anotherMachine"), sub: null }].map((row, index) => {
            const on = chosen === row.key;
            return (
              <button key={row.key} type="button" role="radio" aria-checked={on} tabIndex={on || (!chosen && index === 0) ? 0 : -1} disabled={disabled}
                data-setup-host={row.key === OTHER ? "other" : row.key} onClick={() => pick(row.key)} onKeyDown={(event) => move(event, index)}
                className={cn("flex min-h-9 w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-start transition-colors duration-[120ms] motion-reduce:transition-none hover:bg-ink/[0.06] disabled:cursor-default disabled:opacity-50", on && "bg-ink/[0.06]")}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] font-medium leading-[18px] text-ink" title={row.title}>{row.title}</span>
                  {row.sub && <span className="truncate text-[12px] leading-4 text-ink-tertiary" dir="ltr">{row.sub}</span>}
                </span>
                {on && <Check size={16} aria-hidden="true" className="shrink-0 text-accent-text" />}
              </button>
            );
          })}
        </div>
      )}
      {typing && <input ref={field} data-setup-address="" value={typed} disabled={disabled} onChange={(event) => onType(event.target.value)}
        aria-label={t("serverSetup.address")} placeholder={t("serverSetup.addressPlaceholder")} dir="ltr"
        autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />}
      {hosts !== null && rows.length === 0 && <span className="text-[12px] leading-4 text-ink-secondary">{t("serverSetup.addressHint")}</span>}
    </div>
  );
}

const numberOr = (text: string, fallback: number | undefined) => (text.trim() === "" ? fallback : Number(text.trim()));

const userOf = (target: string | undefined) => /^([^@\s]+)@/.exec(target ?? "")?.[1] ?? null;

/** Ready: its name, what to do there next, and the one thing worth knowing about how it keeps running. Without linger it
 * runs only while something is signed in there, and the account it runs as may not be an admin: an admin runs the command. */
function Ready({ view, onOpen, onDone, homeOffered, onHomeStarted }: { view: InstallView; onOpen: () => void; onDone: () => void; homeOffered: boolean; onHomeStarted: () => void }) {
  const name = view.result?.name ?? hostOf(view.target);
  const user = view.machine?.user ?? userOf(view.target);
  const linger = view.notes.includes("linger");
  const [asking, setAsking] = useState(false);
  const open = useRef<HTMLButtonElement>(null);
  useEffect(() => { open.current?.focus(); }, []);
  return (
    <div role="status" data-setup-ready="" className="flex flex-col items-start gap-3">
      <span className="flex items-center gap-2 text-[14px] font-medium leading-5 text-ink">
        <span aria-hidden="true" className="flex size-5 items-center justify-center rounded-full bg-success"><Check size={12} strokeWidth={2.5} /></span>
        {t("serverSetup.ready", { name })}
      </span>
      <p data-setup-ready-line="" className={BODY}>{t(linger ? "serverSetup.readyNext" : "serverSetup.readyLine", { name })}</p>
      {view.notes.includes("kept") && view.machine?.installed && <p data-setup-kept="" className={BODY}>{t("serverSetup.keptNewer", { name, app: productName(), version: view.machine.installed })}</p>}
      {linger && <div data-setup-linger="" className="flex w-full flex-col gap-2">
        <p className={BODY}>{t(user ? "serverSetup.lingerAdmin" : "serverSetup.lingerAdminNoUser", { name })}</p>
        {user && <CommandRow label="" command={`sudo loginctl enable-linger ${user}`} />}
      </div>}
      <span className="flex flex-wrap items-center gap-2">
        <button ref={open} type="button" data-setup-open="" className="ui-button ui-button-primary" onClick={onOpen}>{t("serverSetup.open", { name })}</button>
        {homeOffered && <button type="button" data-setup-home="" className="ui-button" onClick={() => setAsking(true)}>{t("rail.makeHome", { name })}</button>}
        <button type="button" data-setup-done="" className="settings-quiet cursor-pointer" onClick={onDone}>{t("devices.pair.done")}</button>
      </span>
      {homeOffered && <p data-setup-home-line="" className="text-[12px] leading-4 text-ink-secondary">{t("rail.makeHomeSub", { name })} {t("rail.makeHomeDataStays", { name })}</p>}
      <MakeHomeConfirm id={view.result?.id ?? null} name={name} open={asking} onCancel={() => setAsking(false)} onStarted={() => { setAsking(false); onHomeStarted(); }} />
    </div>
  );
}

export interface ServerSetupProps {
  advanced: boolean;
  /** The existing steps with commands to copy, for Set it up by hand. */
  manual: ReactNode;
  byHand: boolean;
  onByHand: (on: boolean) => void;
  /** Back to the device list, the new server's row open. */
  onFinished: (placeId: string | null) => void;
}

/** Your own server, set up from here: pick a machine this computer reaches over SSH, then one calm list of steps until
 * it's ready. The commands to copy stay one quiet link away. */
export function ServerSetup({ advanced, manual, byHand, onByHand, onFinished }: ServerSetupProps) {
  const bridge = window.ogb?.serverInstall;
  const [view, setView] = useState<InstallView | null>(null);
  const [hosts, setHosts] = useState<SshHost[] | null>(null);
  const [chosen, setChosen] = useState("");
  const [typed, setTyped] = useState("");
  const [name, setName] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [port, setPort] = useState("");
  const [folder, setFolder] = useState("");
  const [homeOffers, setHomeOffers] = useState<string[]>([]);
  const lastInput = useRef<InstallInput | null>(null);
  useEffect(() => bridge?.onState(setView), [bridge]);
  useEffect(() => {
    if (!bridge) return;
    let current = true;
    void bridge.hosts().then((list) => { if (current) { setHosts(list); if (list.length) setChosen((was) => was || list[0]!.name); } }).catch(() => { if (current) setHosts([]); });
    return () => { current = false; };
  }, [bridge]);
  const resultId = view?.status === "done" ? view.result?.id ?? null : null;
  useEffect(() => {
    const offers = window.ogb?.workspaces?.homeOffers;
    if (!resultId || !offers) return;
    let current = true;
    // Main learns who owns a new server in the background: ask a few times while Ready is open.
    const ask = () => void offers().then((ids) => { if (current) setHomeOffers(ids); }).catch(() => {});
    ask();
    const timer = window.setInterval(ask, 3_000);
    return () => { current = false; window.clearInterval(timer); };
  }, [resultId]);

  if (!bridge || byHand) {
    return <div className="flex flex-col gap-5">
      {manual}
      {bridge && <button type="button" data-setup-auto="" className="settings-quiet w-fit cursor-pointer" onClick={() => onByHand(false)}>{t("serverSetup.forMe")}</button>}
    </div>;
  }

  const target = hosts?.length && chosen !== OTHER ? chosen : typed;
  // Main checks the address for real; here it only needs to look like one to enable Set up.
  const host = /^[^\s@]*@?[^\s@]+$/.test(target.trim()) ? hostOf(target.trim()) : null;
  const input: InstallInput = {
    target, name: name.trim(),
    ...(advanced && numberOr(sshPort, undefined) !== undefined ? { sshPort: numberOr(sshPort, undefined) } : {}),
    ...(advanced && numberOr(port, undefined) !== undefined ? { port: numberOr(port, undefined) } : {}),
    ...(advanced && folder.trim() ? { folder: folder.trim() } : {}),
  };
  const start = (with_: InstallInput) => { lastInput.current = with_; void bridge.start(with_).then(setView); };
  const reset = () => void bridge.cancel().then(setView);

  if (view && view.status !== "idle") {
    const failure = view.failure;
    const [what, next] = failure ? FAILURES[failure.code] ?? GENERIC : GENERIC;
    const host = hostOf(view.target);
    if (view.status === "done") {
      const finish = () => { const id = view.result?.id ?? null; reset(); onFinished(id); };
      return <Ready view={view} homeOffered={Boolean(resultId && homeOffers.includes(resultId))}
        onOpen={() => { const id = view.result?.id; reset(); if (id) void window.ogb?.environments?.switch(id); }}
        onDone={finish} onHomeStarted={finish} />;
    }
    return (
      <div data-setup-progress={view.status} className="flex flex-col gap-4">
        <Progress view={view} advanced={advanced}>
          {failure && <div role="alert" data-setup-failure={failure.code} className="flex flex-col items-start gap-2">
            <p className="text-[13px] leading-[18px] text-ink">{t(what, { host, app: productName() })} <span className="text-ink-secondary">{t(next, { host, app: productName() })}</span></p>
          </div>}
        </Progress>
        <span className="flex flex-wrap items-center gap-2">
          {view.status === "running" && <button type="button" data-setup-cancel="" className="ui-button" onClick={reset}>{t("common.cancel")}</button>}
          {view.status === "failed" && <>
            <button type="button" data-setup-retry="" className="ui-button ui-button-primary" onClick={() => start(lastInput.current ?? { target: view.target ?? "" })}>{t("serverSetup.tryAgain")}</button>
            {failure && BY_HAND.has(failure.code) && <button type="button" className="ui-button" onClick={() => { reset(); onByHand(true); }}>{t("serverSetup.byHand")}</button>}
            <CopyDetails text={setupDetails(view, window.ogb?.app?.version ?? null)} />
            <button type="button" data-setup-back="" className="settings-quiet cursor-pointer" onClick={reset}>{t("serverSetup.change")}</button>
          </>}
        </span>
      </div>
    );
  }

  const label = host;
  return (
    <form data-setup-pick="" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (host) start(input); }}>
      <HostPicker hosts={hosts} chosen={chosen} onChoose={setChosen} typed={typed} onType={setTyped} disabled={false} />
      <SettingsField label={t("serverSetup.name")}>
        <input data-setup-name="" value={name} maxLength={60} onChange={(event) => setName(event.target.value)} placeholder={label ?? t("serverSetup.namePlaceholder")} dir="auto" autoComplete="off" className={SETTINGS_INPUT} />
      </SettingsField>
      {advanced && <div data-setup-advanced="" className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
        <SettingsField label={t("serverSetup.sshPort")}>
          <input data-setup-ssh-port="" inputMode="numeric" value={sshPort} onChange={(event) => setSshPort(event.target.value.replace(/\D/g, "").slice(0, 5))} placeholder="22" className={SETTINGS_INPUT} />
        </SettingsField>
        <SettingsField label={t("serverSetup.port")}>
          <input data-setup-port="" inputMode="numeric" value={port} onChange={(event) => setPort(event.target.value.replace(/\D/g, "").slice(0, 5))} placeholder={String(SETUP_DEFAULTS.port)} className={SETTINGS_INPUT} />
        </SettingsField>
        <div className="col-span-full">
          <SettingsField label={t("serverSetup.folder")} hint={t("serverSetup.folderHint")}>
            <input data-setup-folder="" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder={SETUP_DEFAULTS.folder} dir="ltr" autoComplete="off" spellCheck={false} className={cn(SETTINGS_INPUT, "font-mono")} />
          </SettingsField>
        </div>
      </div>}
      <span className="flex flex-wrap items-center gap-2">
        <button type="submit" data-setup-start="" disabled={!host} className="ui-button ui-button-primary">{label ? t("serverSetup.setUp", { host: label }) : t("serverSetup.setUpPlain")}</button>
        <button type="button" data-setup-by-hand="" className="settings-quiet cursor-pointer" onClick={() => onByHand(true)}>{advanced ? t("serverSetup.copyCommands") : t("serverSetup.byHand")}</button>
      </span>
    </form>
  );
}
