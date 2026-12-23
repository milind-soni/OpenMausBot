import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";

import type { Audio, Voice } from "./elevenlabs.ts";

const SAY = "/usr/bin/say";
const execFileAsync = promisify(execFile);

export function systemVoicesAvailable(platform: string = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

/** The Windows app reads with Windows' default voice when none is picked: SAPI falls back to it for any name. */
export function speaksWithoutPick(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === "win32" && env.OMB_DESKTOP_PARENT === "1";
}

export type Runner = (file: string, args: string[], timeout: number) => Promise<{ stdout: string }>;

// windowsHide: without it every PowerShell run flashes a console window on Windows.
const defaultRun: Runner = (file, args, timeout) => execFileAsync(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });

const powerShell = () =>
  win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

// Windows' own voices (System.Speech, in every Windows since 7). ConvertTo-Json -InputObject keeps a one-voice list a
// list in Windows PowerShell 5.1.
const WINDOWS_LIST = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name; gender = [string]$_.VoiceInfo.Gender } })
$synth.Dispose()
ConvertTo-Json -Compress -InputObject $voices`;

// The text and voice arrive in a UTF-8 JSON file, never on the command line: PowerShell would read quotes in them as code.
// A voice that is no longer installed reads in the system's default voice rather than failing.
const WINDOWS_SAY = `param([string]$Request)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$job = Get-Content -LiteralPath $Request -Raw -Encoding UTF8 | ConvertFrom-Json
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  if ($job.voice) { try { $synth.SelectVoice([string]$job.voice) } catch {} }
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(22050, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $synth.SetOutputToWaveFile([string]$job.out, $format)
  $synth.Speak([string]$job.text)
} finally {
  $synth.Dispose()
}`;

const encodedCommand = (script: string) => Buffer.from(script, "utf16le").toString("base64");

type WindowsVoice = { name?: unknown; culture?: unknown; gender?: unknown };

export function parseWindowsVoices(stdout: string): Voice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim() || "[]");
  } catch {
    return [];
  }
  const list: WindowsVoice[] = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed as WindowsVoice] : [];
  return list.flatMap((voice) => {
    const id = typeof voice.name === "string" ? voice.name.trim() : "";
    if (!id) return [];
    const locale = typeof voice.culture === "string" ? voice.culture.trim() : "";
    const details = [locale, voice.gender].filter((part): part is string => typeof part === "string" && part.length > 0);
    return [{ id, label: id, ...(locale ? { locale } : {}), ...(details.length ? { description: details.join(" — ") } : {}) }];
  });
}

/** The header above `say -v ?`'s table is localized, so anything without the `name  lang  # sample` shape is ignored. */
export function parseVoiceList(stdout: string): Voice[] {
  const voices: Voice[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^(.+?)\s+([a-zA-Z]{2,3}(?:[_-][a-zA-Z0-9]+)+)\s+#\s*(.+)$/.exec(line.trimEnd());
    if (!match) continue;
    const [, name, locale, sample] = match;
    const id = name.trim();
    if (!id || voices.some(v => v.id === id)) continue;
    voices.push({ id, label: id, locale, description: `${locale} — ${sample.trim()}` });
  }
  return voices;
}

export async function listSystemVoices(run: Runner = defaultRun, platform: string = process.platform): Promise<Voice[]> {
  try {
    if (platform === "win32") {
      const { stdout } = await run(powerShell(), [...POWERSHELL_ARGS, "-EncodedCommand", encodedCommand(WINDOWS_LIST)], 15_000);
      return parseWindowsVoices(stdout);
    }
    const { stdout } = await run(SAY, ["-v", "?"], 5_000);
    return parseVoiceList(stdout);
  } catch {
    return [];
  }
}

/** 22 kHz mono WAV, written by `say` itself (or Windows' speech synthesizer); an empty voice id is the system's own default. */
export async function synthesizeSystem(text: string, voiceId: string | undefined, run: Runner = defaultRun, platform: string = process.platform): Promise<Audio> {
  const trimmed = text.trim();
  if (!trimmed) return { bytes: new Uint8Array(), mime: "audio/wav" };
  const dir = await mkdtemp(join(tmpdir(), "openmausbot-say-"));
  const out = join(dir, "utterance.wav");
  try {
    if (platform === "win32") {
      const script = join(dir, "say.ps1");
      const request = join(dir, "request.json");
      await writeFile(script, WINDOWS_SAY, "utf8");
      await writeFile(request, JSON.stringify({ text: trimmed, voice: voiceId?.trim() ?? "", out }), "utf8");
      await run(powerShell(), [...POWERSHELL_ARGS, "-File", script, "-Request", request], 60_000);
      return { bytes: new Uint8Array(await readFile(out)), mime: "audio/wav" };
    }
    const args = ["-o", out, "--data-format=LEI16@22050"];
    if (voiceId?.trim()) args.push("-v", voiceId.trim());
    // `say` reads a leading "--input-file=" or "--output-file=" in the text as its own option; after `--` it is speech.
    args.push("--", trimmed);
    await run(SAY, args, 30_000);
    return { bytes: new Uint8Array(await readFile(out)), mime: "audio/wav" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
