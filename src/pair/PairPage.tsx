import { useEffect, useRef, useState } from "react";
import { DesktopWorkspaceSwitcher } from "../components/DesktopWorkspaceSwitcher";
import { productName } from "../lib/brand";

import {
  defaultDeviceLabel,
  isConnected,
  newAttemptId,
  pairWithCode,
  readSessionState,
  reasonWorthShowing,
  rememberedTeamSignIn,
  startEmailSignIn,
  verifyEmailSignIn,
  type EnvironmentDescriptor,
  type SessionState,
} from "../lib/session";
import { pairedDestination } from "../lib/phone-pairing";
import { CUSTOMERS_LINK } from "../lib/connect-link";
import { t } from "../lib/i18n";
import { formatPairingCode, PAIRING_INPUT_PROBLEM_KEY, readPairingInput } from "../../shared/pairing-code";
import type { CustomersView } from "../../shared/customers";
import { isLoopbackHost, isPrivateHost } from "../../shared/private-host";
import { serverFetch } from "../lib/relay-server";

const input = "mt-1 w-full rounded-md border border-hairline/40 bg-inset px-3 py-2 text-[14px] text-ink outline-none focus:border-accent-border";
const button = "mt-5 w-full rounded-md bg-accent px-4 py-2 text-[14px] font-medium text-accent-ink disabled:opacity-50";
const fieldLabel = "mt-4 block text-[12px] font-medium text-ink-secondary";

/** Only the desktop app pairs from a link at once; a browser asks, so a sent link cannot sign it in unseen. */
export function pairsAutomatically(initialCode: string | null, desktop = typeof window !== "undefined" && Boolean(window.ogb?.workspaces)): boolean {
  return Boolean(initialCode) && desktop;
}

export function pairIntro({ mode, sent, refused = false, email, cloudHome, codeInTerminal = false }: { mode: "email" | "code" | null; sent: boolean; refused?: boolean; email: string; cloudHome: boolean; codeInTerminal?: boolean }): string {
  if (mode === "email" && refused) return t("phone.signIn.newestCode");
  if (mode === "email") return sent ? t("pair.intro.emailSent", { email }) : t("pair.intro.email");
  if (cloudHome) return t("pair.intro.cloud", { app: productName(), open: t("cloudHome.connect"), section: t("settings.section.cloudAccount") });
  return codeInTerminal ? t("pair.intro.terminal", { app: productName() }) : t("pair.intro.code");
}

/** The sentence for a wrong kind of code (an email's sign-in code, an old six-digit code, a script key), else null. */
export function codeProblem(code: string): string | null {
  const read = readPairingInput(code);
  return read.kind === "wrong" && read.problem !== "notACode" ? t(PAIRING_INPUT_PROBLEM_KEY[read.problem]) : null;
}

export function codeReady(code: string): boolean {
  const kind = readPairingInput(code).kind;
  return kind === "code" || kind === "credential";
}

/** The phone app opens this server with the code already filled in. */
export function openInAppLink(origin: string, code: string): string {
  const read = readPairingInput(code);
  const filled = read.kind === "code" ? `&code=${encodeURIComponent(formatPairingCode(read.code))}` : "";
  return `openmausbot://pair?address=${encodeURIComponent(origin)}${filled}`;
}

/** What to do without a code: the command on a server the CLI runs; on one the desktop app runs, which refuses that command
 * (cli-pairing.ts desktopOwnedRefusal), a code from the app's Settings, or in the app's own window, whose Settings is the
 * page that won't open, quitting and reopening the app. Nothing on a Cloud, whose intro says where its codes come from. */
export function noCodeHint(environment: EnvironmentDescriptor | null, ownPage = typeof window !== "undefined" && window.ogb?.app?.ownPage === true): "command" | "app" | "reopen" | null {
  if (environment?.capabilities.cloudHome === true || environment?.capabilities.cloudTeam === true) return null;
  if (environment?.capabilities.selfUpdate !== "desktop-managed") return "command";
  return ownPage ? "reopen" : "app";
}

/** The command that makes a code on this server, as its own terminal takes it. Docker and Podman run it where the port is
 * known; elsewhere the page's port is likely the server's own on a private address. Behind a forward it is not, and
 * `pair` then finds the server its data folder names (cli-ports.ts runningElsewhere). */
export function makeCodeCommand(environment: EnvironmentDescriptor | null, where: { protocol: string; hostname: string; port?: string } | null): string {
  const install = environment?.capabilities.install;
  if (install === "docker") return "docker compose exec omb openmausbot pair";
  if (install === "podman-service") return "podman exec -it openmausbot openmausbot pair";
  const port = where?.protocol === "http:" && isPrivateHost(where.hostname) && where.port && where.port !== "8799" ? ` --port ${where.port}` : "";
  return `${install === "source" ? "pnpm omb" : "npx openmausbot"} pair${port}`;
}

/** The link opens the phone app, so only a phone or tablet is offered it. A tablet asking for desktop sites says
 * Macintosh (iPad) or Linux (Android) and is told apart by its touch screen. */
export function phoneBrowser(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent, touchPoints = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints ?? 0): boolean {
  return /iPhone|iPad|iPod|Android/.test(userAgent) || (/Macintosh|Linux/.test(userAgent) && touchPoints > 0);
}

/** Plain http to the open internet: the session cookie and every chat would cross it readable. */
export function unencryptedPublic(where: { protocol: string; hostname: string }): boolean {
  return where.protocol === "http:" && !isPrivateHost(where.hostname);
}

/** A team's Cloud: the person's team page on MausBot Cloud, as their signed-in session told this browser (never before
 * sign-in), where they open it again. Only an https page (or a loopback fixture's). */
export function teamPage(environment: EnvironmentDescriptor | null, remembered: string | null = rememberedTeamSignIn()): string | null {
  if (!environment?.capabilities.cloudTeam || typeof remembered !== "string") return null;
  try {
    const url = new URL(remembered);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || loopback) && !url.username && !url.password && !url.hash ? url.href : null;
  } catch { return null; }
}

export function pairTitle(environment: EnvironmentDescriptor | null, mode: "email" | "code" | null): string {
  if (environment?.capabilities.cloudTeam) return environment.label;
  if (environment?.capabilities.cloudHome) return t("pair.myCloud");
  return t(mode === "email" ? "pair.signInTo" : "pair.connectTo", { name: environment?.label || t("pair.thisOpenMausBot", { app: productName() }) });
}

/** In the app, on a saved server's page (never this computer's own): the way back to This computer, else null. */
export function backToComputer(ogb: Window["ogb"] = typeof window === "undefined" ? undefined : window.ogb): (() => Promise<unknown>) | null {
  const back = ogb?.workspaces?.thisComputer;
  return ogb?.app?.ownPage === false && typeof back === "function" ? back : null;
}

/** A team's page whose session ended because its person is no longer in the team: one sentence, nothing that can't work. */
export function TeamLeftPage({ team }: { team: string | null }) {
  return <main data-team-left className="flex min-h-screen items-center justify-center bg-app px-6 text-ink">
    <p role="status" className="max-w-[420px] text-[16px]">{t("homeLine.left", { name: team ?? t("pair.thisOpenMausBot", { app: productName() }) })}</p>
  </main>;
}

/** How long the page says what changed before it opens the place. */
const JOINED_MS = 1_600;
/** How long a sign-in that just worked waits for the page to learn what it signed in to. */
const DESCRIBED_WAIT_MS = 1_500;

/** A computer or server of the person's own, by its own word: not a Cloud, and not a team's. */
export function ownComputer(environment: EnvironmentDescriptor | null): environment is EnvironmentDescriptor {
  return Boolean(environment && !environment.capabilities.cloudHome && !environment.capabilities.cloudTeam);
}

const soon = <T,>(answer: Promise<T>): Promise<T | null> =>
  Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), DESCRIBED_WAIT_MS))]);

const mayChangeCustomers = (): Promise<boolean> => serverFetch("/api/customers")
  .then((r) => (r.ok ? r.json() as Promise<CustomersView> : null))
  .then((view) => view?.shown === true && view.locked === null, () => false);

export function PairPage({ initialCode, initialEmail = null, reason, reasonKey }: { initialCode: string | null; initialEmail?: string | null; reason?: string; reasonKey?: string }) {
  const [code, setCode] = useState(initialCode ?? "");
  const [label, setLabel] = useState(defaultDeviceLabel());
  const [environment, setEnvironment] = useState<EnvironmentDescriptor | null>(null);
  // False until the server has said what it is, or has not answered in time: until then the title and the form are kept
  // out of sight, so the form that opens is the one that stays.
  const [placeKnown, setPlaceKnown] = useState(false);
  const [session, setSession] = useState<SessionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState(() => newAttemptId());
  // The form the person chose, once they have; else the one the place offers first.
  const [picked, setPicked] = useState<"email" | "code" | null>(initialEmail && !initialCode ? "email" : null);
  const [email, setEmail] = useState(initialEmail ?? "");
  const [otp, setOtp] = useState("");
  const [codeStep, setCodeStep] = useState(false);
  const [asked, setAsked] = useState<"sent" | "refused" | null>(null);
  const [opening, setOpening] = useState(() => pairsAutomatically(initialCode));
  const [joined, setJoined] = useState<{ to: string; name: string } | null>(null);
  const described = useRef<Promise<EnvironmentDescriptor | null> | null>(null);
  // Signed in to a computer of the person's own: a moment to say what changed, then the place itself (Open now goes at
  // once). A Cloud, a team's or a server that doesn't say what it is opens at once, as before. A browser that was signed in
  // already did it to change customers, so it lands there.
  const finish = async () => {
    const asked = pairedDestination(location.search);
    const [known, customers] = await Promise.all([soon(described.current ?? Promise.resolve(null)), asked === "/" && pairsAgain && soon(mayChangeCustomers())]);
    const next = customers ? CUSTOMERS_LINK : asked;
    if (!ownComputer(known)) { location.replace(next); return; }
    setJoined({ to: next, name: known.label });
    setTimeout(() => location.replace(next), JOINED_MS);
  };

  useEffect(() => {
    if (!opening || !initialCode) return;
    let active = true;
    void pairWithCode({ code: initialCode, label, attemptId }).then((result) => {
      if (!active) return;
      if (result.ok) { void finish(); return; }
      setOpening(false);
      setError(result.error);
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let active = true;
    described.current = soon(serverFetch("/.well-known/openmausbot/environment")
      .then((r) => (r.ok ? r.json() as Promise<EnvironmentDescriptor> : null))
      .catch(() => null));
    void described.current.then((description) => {
      if (!active) return;
      setEnvironment(description);
      setPlaceKnown(true);
    });
    void readSessionState().then((value) => { if (active) setSession(value); });
    return () => { active = false; };
  }, []);

  const connected = isConnected(session);
  // A link made on the person's own server signs this browser in once more: changing customers needs such a sign-in
  // (server/platform/app-admin.ts). A Cloud's link only opens the Cloud, which a signed-in browser does without its code,
  // so nothing is offered before the page knows where it is.
  const pairsAgain = session?.kind === "session" && Boolean(initialCode) && ownComputer(environment);
  const ownPage = typeof window !== "undefined" && window.ogb?.app?.ownPage === true;
  const emailOffered = environment?.capabilities.emailSignIn === true;
  // A server that lets people in by email opens on that, and offers no code form beside it: a visitor can hold no pairing
  // code, which only the server's own command makes, and that command's link still opens the code form. The app's own
  // page, and a link that carries a code, open on the code.
  const emailFirst = emailOffered && !ownPage;
  const mode = picked ?? (initialCode || !emailFirst ? "code" : "email");
  const cloudHome = environment?.capabilities.cloudHome === true;
  const hint = noCodeHint(environment, ownPage);
  const problem = codeProblem(code);
  const where = typeof location !== "undefined" && typeof location.protocol === "string" ? location : null;
  const back = backToComputer();

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await pairWithCode({ code, label, attemptId });
    setBusy(false);
    if (result.ok) {
      await finish();
      return;
    }
    setError(result.error);
  }

  async function submitEmail(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = codeStep ? await verifyEmailSignIn({ email, code: otp, label }) : await startEmailSignIn(email);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      if (!codeStep) setAsked(result.limited ? asked ?? "refused" : null);
      if (result.limited) setCodeStep(true);
      return;
    }
    if (codeStep) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setAsked("sent");
    setCodeStep(true);
  }

  function switchMode(next: "email" | "code") {
    setPicked(next);
    setError(null);
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-app px-6 text-ink">
      <div className="absolute left-3 top-12 max-w-[280px]"><DesktopWorkspaceSwitcher /></div>
      <div className="w-full max-w-[420px]">
        {where && unencryptedPublic(where) ? <p role="alert" className="mb-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-[13px] text-warning">{t("pair.notEncrypted")}</p> : null}
        {joined !== null ? (
          <div role="status" data-pair-joined="">
            <p className="text-[20px] font-semibold">{t("pair.joined", { name: joined.name })}</p>
            <p className="mt-1.5 text-[14px] leading-relaxed text-ink-secondary">{window.ogb?.workspaces ? t("pair.joinedDesktop", { name: joined.name }) : t("pair.joinedBrowser")}</p>
            <a href={joined.to} className="mt-4 inline-block text-[14px] text-accent underline">{t("pair.openNow")}</a>
          </div>
        ) : opening ? (
          <p role="status" className="text-[20px] font-semibold">{cloudHome ? t("pair.openingCloud") : t("pair.connectingTo", { name: environment?.label || t("pair.thisOpenMausBot") })}</p>
        ) : <div className={placeKnown ? undefined : "invisible"}>
        <h1 className="text-[20px] font-semibold">{pairTitle(environment, mode)}</h1>
        <p className="mt-1.5 text-[14px] leading-relaxed text-ink-secondary">
          {environment?.platform && !cloudHome ? `${t("pair.version", { version: environment.version, platform: environment.platform })} ` : ""}
          {pairIntro({ mode, sent: codeStep, refused: codeStep && asked === "refused", email, cloudHome, codeInTerminal: environment?.capabilities.terminalStart === true && where !== null && isLoopbackHost(where.hostname) })}
        </p>
        {reasonWorthShowing(reason, reasonKey) && !connected ? <p className="mt-3 text-[13px] text-ink-secondary">{reasonWorthShowing(reason, reasonKey)}</p> : null}
        {error && cloudHome && initialCode ? <p className="mt-3 text-[13px] text-ink-secondary">{t("pair.expired", { app: productName(), open: t("cloudHome.connect"), section: t("settings.section.cloudAccount") })}</p> : null}
        {!connected && teamPage(environment) ? <div data-team-sign-in className="mt-4 flex flex-col items-start gap-1.5">
          <a href={teamPage(environment)!} className="rounded-md bg-accent px-4 py-2 text-[14px] font-medium text-accent-ink">{t("pair.team.open", { team: environment!.label })}</a>
          <p className="text-[13px] text-ink-secondary">{t("pair.team.openHint")}</p>
        </div> : null}
        </div>}
        {connected && !opening && joined === null ? (
          <p className="mt-4 text-[14px]">
            {t("pair.alreadyConnected")}{" "}
            <a href="/" className="text-accent underline">
              {t("pair.openApp")}
            </a>
          </p>
        ) : null}
        {opening || joined !== null || (connected && !pairsAgain) ? null : <div className={placeKnown ? undefined : "invisible"}>{mode === "email" ? (
          <form onSubmit={submitEmail}>
            <label className={fieldLabel} htmlFor="signin-email">
              {t("cloudBuy.signIn.email")}
            </label>
            <input
              id="signin-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setCodeStep(false);
                setAsked(null);
                setOtp("");
              }}
              autoComplete="email"
              inputMode="email"
              spellCheck={false}
              className={input}
            />
            {codeStep ? (
              <>
                <label className={fieldLabel} htmlFor="signin-code">
                  {t("pair.emailCode")}
                </label>
                <input
                  id="signin-code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  placeholder="12345678"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  spellCheck={false}
                  className={`${input} font-mono text-[15px] tracking-[0.12em]`}
                />
                <label className={fieldLabel} htmlFor="signin-label">
                  {t("pair.deviceLabel")}
                </label>
                <input id="signin-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
              </>
            ) : null}
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !email.includes("@") || (codeStep && otp.replace(/\D/g, "").length < 8)} className={button}>
              {t(busy ? (codeStep ? "pair.signingIn" : "pair.sending") : codeStep ? "pair.signIn" : "cloudBuy.signIn.send")}
            </button>
            {codeStep ? (
              <button type="button" onClick={() => setCodeStep(false)} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                {t("pair.resend")}
              </button>
            ) : null}
            {ownPage || initialCode ? (
              <button type="button" onClick={() => switchMode("code")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                {t("pair.useCode")}
              </button>
            ) : null}
          </form>
        ) : (
          <form onSubmit={submitCode}>
            <label className={fieldLabel} htmlFor="pair-code">
              {t("pair.code")}
            </label>
            <input
              id="pair-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setAttemptId(newAttemptId());
              }}
              placeholder="XXXX-XXXX-XXXX"
              aria-describedby={initialCode && code === initialCode ? "pair-code-from-link" : undefined}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${input} font-mono text-[15px] tracking-[0.12em]`}
            />
            {initialCode && code === initialCode ? <p id="pair-code-from-link" className="mt-1 text-[12px] text-ink-secondary">{t("pair.fromLink")}</p> : null}
            <label className={fieldLabel} htmlFor="pair-label">
              {t("pair.deviceLabel")}
            </label>
            <input id="pair-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
            {problem ? <p role="alert" className="mt-3 text-[13px] text-danger">{problem}</p> : error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !codeReady(code)} className={button}>
              {t(busy ? "pair.connecting" : "pair.connect")}
            </button>
            {where?.origin && phoneBrowser() ? (
              <p className="mt-3 text-[13px] text-ink-secondary">
                {t("pair.onPhone")}{" "}
                <a href={openInAppLink(where.origin, code)} className="text-accent underline">{t("pair.openInApp", { app: productName() })}</a>
              </p>
            ) : null}
            {hint === "command" ? (
              <p className="mt-3 text-[13px] text-ink-secondary">
                {t("pair.noCode")} <code className="select-all rounded bg-inset px-1.5 py-0.5 text-[12px] text-ink">{makeCodeCommand(environment, where)}</code>
              </p>
            ) : hint ? (
              <p className="mt-3 text-[13px] text-ink-secondary">{t(hint === "app" ? "pair.noCode.app" : "pair.noCode.reopen", { app: productName() })}</p>
            ) : null}
            {emailOffered ? (
              <p className="mt-5 border-t border-hairline/40 pt-4 text-[13px] text-ink-secondary">
                {t("pair.invitedByEmail")}{" "}
                <button type="button" onClick={() => switchMode("email")} className="text-accent underline">
                  {t("pair.useEmail")}
                </button>
              </p>
            ) : null}
          </form>
        )}</div>}
        {back && !opening ? (
          <button type="button" data-pair-this-computer onClick={() => void back().catch(() => {})} className="ui-button ui-button-md mt-5 w-full">
            {t("pair.backTo", { place: t("rail.thisComputer") })}
          </button>
        ) : null}
      </div>
    </main>
  );
}
