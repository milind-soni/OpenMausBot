import { spawn } from "node:child_process";
import { homedir } from "node:os";

import { qrToString, untilText } from "./cli-pairing.ts";
import { prose } from "./headless/view.ts";
import { botColour, face, FACE_MS, FACE_WIDTH, type Mood } from "./terminal/faces.ts";
import { hang, lineText, lineWidth, span, type Line } from "./terminal/style.ts";
import { drawLines, LiveLines, type Terminal } from "./terminal/terminal.ts";
import { textWidth, wordRows } from "./terminal/text.ts";
import { BASE_THEME as THEME } from "./terminal/theme.ts";

const MAUSBOT = botColour({});
const GAP = 3;
/** The fewest columns that words are read in. */
const ROOM = 20;

/** Its face is for a person's terminal; plain text starts at the words. */
const headed = (words: Line, terminal: Terminal | undefined, mood: Mood = "idle", tick = 0): Line =>
  (terminal ? [span(" "), ...face(MAUSBOT, mood, tick), span(" "), ...words] : words);
const marginOf = (terminal: Terminal | undefined): Line => [span(" ".repeat(terminal ? FACE_WIDTH + 2 : 2))];
const columnsOf = (terminal: Terminal | undefined): number => terminal?.columns() ?? 80;
const textOf = (lines: readonly Line[], terminal: Terminal | undefined): string => (terminal ? drawLines(terminal, lines) : lines.map(lineText).join("\n"));

interface Fact { name: string; value: string; note?: string | undefined }

/** A value is there to be copied, so it is never wrapped: only its note goes to the next row. */
function facts(rows: readonly Fact[], terminal: Terminal | undefined): Line[] {
  const [margin, columns] = [marginOf(terminal), columnsOf(terminal)];
  const names = Math.max(...rows.map(({ name }) => textWidth(name)));
  return rows.flatMap(({ name, value, note }) => {
    const row: Line = [...margin, span(`${name}${" ".repeat(names - textWidth(name) + GAP)}`, THEME.muted), span(value, THEME.accent)];
    if (!note) return [row];
    const beside: Line = [...row, span(`${" ".repeat(GAP)}${note}`, THEME.muted)];
    const under: Line = [...margin, span(" ".repeat(names + GAP))];
    return lineWidth(beside) <= columns ? [beside] : [row, ...hang(under, under, [span(note, THEME.muted)], columns)];
  });
}

/** A command is there to be copied, so it is never wrapped either: its words go below it where they have no room beside it. */
function commands(rows: ReadonlyArray<[command: string, does: string]>, terminal: Terminal | undefined): Line[] {
  const [margin, columns] = [marginOf(terminal), columnsOf(terminal)];
  const widest = Math.max(...rows.map(([command]) => textWidth(command)));
  const under: Line = [...margin, span(" ".repeat(widest + GAP))];
  const below: Line = [...margin, span("  ")];
  return rows.flatMap(([command, does]) => (columns - lineWidth(under) < ROOM
    ? [[...margin, span(command, THEME.accent)], ...hang(below, below, [span(does)], columns)]
    : hang([...margin, span(command, THEME.accent), span(" ".repeat(widest - textWidth(command) + GAP))], under, [span(does)], columns)));
}

const sentence = (words: string, terminal: Terminal | undefined): Line[] => hang(marginOf(terminal), marginOf(terminal), prose(words, THEME.muted), columnsOf(terminal));

const PICTURE = /^[\u2580\u2584\u2588 ]+$/;

/** A picture to scan, whole: in a window with no room for the margin it goes without. */
function picture(rows: readonly string[], terminal: Terminal | undefined): Line[] {
  const margin = marginOf(terminal);
  const fits = lineWidth(margin) + Math.max(0, ...rows.map(textWidth)) <= columnsOf(terminal);
  return rows.map((row) => [...(fits ? margin : []), span(row)]);
}

/** Text written for any output, in the margin of this screen, with a row broken only between words and never inside a command. */
export function inMargin(text: string, terminal: Terminal | undefined): string {
  if (!terminal) return text;
  const [margin, columns] = [marginOf(terminal), columnsOf(terminal)];
  const rows = text.split("\n");
  return textOf(rows.flatMap((row) => {
    if (!row.trim()) return [[]];
    if (PICTURE.test(row)) return picture([row], terminal);
    const words = row.trimStart();
    const lead: Line = [...margin, span(" ".repeat(row.length - words.length))];
    const whole = prose(words, THEME.muted).map((part) => (part.style === THEME.muted ? part.text : part.text.replaceAll(" ", "\u00a0"))).join("");
    return wordRows(whole, Math.max(ROOM, columns - lineWidth(lead))).map((part) => [...lead, ...prose(part.replaceAll("\u00a0", " "))]);
  }), terminal);
}

const overSsh = (env: NodeJS.ProcessEnv): boolean => Boolean(env.SSH_CONNECTION || env.SSH_TTY);

/** Whether a dropped connection closes this window; tmux and screen keep theirs. */
export const endsWithConnection = (env = process.env): boolean => overSsh(env) && !env.TMUX && !env.STY;

/** No shell commands, credentials or remote URLs go to the OS URL opener. */
export async function openDashboard(port: number, env = process.env): Promise<boolean> {
  if (overSsh(env) || (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY)) return false;
  const url = `http://127.0.0.1:${port}`;
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  return new Promise((done) => {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    const timer = setTimeout(() => { child.kill(); done(false); }, 3000);
    child.once("error", () => { clearTimeout(timer); done(false); });
    child.once("exit", (code) => { clearTimeout(timer); done(code === 0); });
  });
}

export interface Running {
  /** It ran before this command, which started nothing. */
  already?: true;
  version?: string;
  /** This computer's own address for it. */
  address: string;
  /** A browser on this computer shows it. */
  opened: boolean;
  /** Signs one browser in, once. */
  signIn?: { link: string; code: string; expiresAt: number } | undefined;
  log?: string | undefined;
}

/** `~` for the home folder, where a shell reads it back. */
export function shortPath(path: string, home = homedir(), platform = process.platform): string {
  return platform !== "win32" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function runningText({ already, version, address, opened, signIn, log }: Running, terminal: Terminal | undefined, now = Date.now()): string {
  const once = signIn && `works once, until ${untilText(signIn.expiresAt, now)}`;
  const rows: Fact[] = [{ name: "Open", value: signIn?.link ?? address, note: opened ? undefined : ["on this computer", once].filter(Boolean).join("; ") }];
  if (signIn && opened) rows.push({ name: "Code", value: signIn.code, note: `if your browser asks; ${once}` });
  if (log) rows.push({ name: "Log", value: shortPath(log) });
  const heading: Line = [span(already ? "MausBot is already running" : "MausBot is running", THEME.strong), ...(version ? [span(`  ${version}`, THEME.muted)] : [])];
  return textOf([[], headed(heading, terminal), [], ...facts(rows, terminal)], terminal);
}

/** Mints this computer's browser its own code, opens it, and says both at once. */
export async function sayStarted(
  server: Pick<Running, "version" | "address" | "log">,
  { mint, open }: { mint?: (() => Promise<{ code: string; expiresAt: number }>) | undefined; open(): Promise<boolean> },
  terminal: Terminal | undefined, log: (line: string) => void,
): Promise<void> {
  let refused: string | undefined;
  const minted = await mint?.().catch((error: unknown) => { refused = error instanceof Error ? error.message : String(error); });
  const signIn = minted ? { link: `${server.address}/pair#code=${minted.code}`, code: minted.code, expiresAt: minted.expiresAt } : undefined;
  log(runningText({ ...server, signIn, opened: await open() }, terminal));
  if (refused) log(textOf(sentence(`No sign-in code: ${refused}`, terminal), terminal));
}

/** Lets one phone in: a picture to scan, and the same by hand. `invite` is the link that only the app reads. */
export function phoneText({ origin, code, expiresAt, invite }: { origin: string; code: string; expiresAt: number; invite?: string | null }, terminal: Terminal | undefined, now = Date.now()): string {
  return textOf([
    [], [...marginOf(terminal), span("Your phone", THEME.strong)],
    ...sentence(invite ? "Scan this in the MausBot app, not with the camera. Then choose Connect there." : "Scan this with its camera, or in the MausBot app. Then choose Connect there.", terminal), [],
    ...picture(qrToString(invite ?? `${origin}/pair#code=${code}`).split("\n").filter(Boolean), terminal), [],
    ...facts([
      { name: "Open", value: `${origin}/pair`, note: "if it can't scan" },
      { name: "Code", value: code, note: `works once, until ${untilText(expiresAt, now)}; keep it private` },
    ], terminal), [],
    ...sentence("It can then chat and approve, not change settings or add devices.", terminal),
  ], terminal);
}

export const phoneLaterText = (command: string, terminal: Terminal | undefined): string => textOf([
  [], ...sentence("Your phone can't reach MausBot yet, so there is no code for it.", terminal),
  ...commands([[command, "makes one, once the address answers"]], terminal),
], terminal);

/** What there is to do from here, last on the screen. `command` writes one the way this server was started; `service` is the one that keeps it running where this window ends with its connection. */
export function nextText(command: (rest: string) => string, { routed, already, service }: { routed?: boolean; already?: true; service?: string | undefined }, terminal: Terminal | undefined): string {
  return textOf([
    [], ...commands([
      [command("chat"), "talk to your bots in a terminal"],
      [command("pair"), routed ? "a code for another device" : "a code for another browser"],
      [command("setup"), "change your AI or add a phone; stop MausBot first"],
      ...(service ? [[command(service), "keep it running when you disconnect"] satisfies [string, string]] : []),
    ], terminal),
    [], ...(already ? [] : [...sentence(`${service ? "MausBot stops when you disconnect. Ctrl+C stops it too" : "Keep this window open. Ctrl+C stops MausBot"}; your work stays saved.`, terminal), []]),
  ], terminal);
}

/** Setup writes the files that a running server holds. */
export const stopFirstText = (setup: string, address: string, terminal: Terminal | undefined): string => textOf([
  [], headed([span("MausBot is running, and setup needs it stopped.", THEME.strong)], terminal), [],
  ...commands([
    [setup, "run it again once MausBot is stopped"],
    [address, "or change your AI while it runs, in Settings"],
  ], terminal), [],
], terminal);

export const stoppedText = (command: string, terminal: Terminal | undefined): string =>
  textOf([[], headed([span(`MausBot stopped. ${command} starts it again.`)], terminal, "paused")], terminal);

/** Says that it is starting until the returned function is called. */
export function starting(terminal: Terminal | undefined, log: (line: string) => void): () => void {
  const words: Line = [span("Starting MausBot\u2026")];
  if (!terminal) {
    log(lineText(words));
    return () => undefined;
  }
  const live = new LiveLines(terminal);
  const draw = () => live.draw([[], headed(words, terminal, "working", Math.floor(Date.now() / FACE_MS))]);
  const timer = setInterval(draw, FACE_MS).unref();
  draw();
  return () => {
    clearInterval(timer);
    live.clear();
  };
}
