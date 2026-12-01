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

/** Windows PowerShell 5.1, which ships with every Windows 10 and 11 and loads .NET Framework's System.Speech (SAPI). */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** PowerShell's -EncodedCommand is base64 of UTF-16LE, so nothing in the script meets Windows argument quoting. */
function encodedCommand(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/** Names, cultures and genders of the enabled SAPI voices, one tab-separated line each, as UTF-8. */
const LIST_WINDOWS_VOICES = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Speech",
  "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
  "try { foreach ($voice in $synth.GetInstalledVoices()) { if ($voice.Enabled) { $info = $voice.VoiceInfo; [Console]::Out.WriteLine($info.Name + \"`t\" + $info.Culture.Name + \"`t\" + $info.Gender) } } } finally { $synth.Dispose() }",
].join("; ");

/** The text and the voice reach the script only inside a JSON file it reads, never in the command. */
export function windowsSpeakScript(jobPath: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Speech",
    `$job = Get-Content -LiteralPath '${jobPath.replace(/'/g, "''")}' -Raw -Encoding UTF8 | ConvertFrom-Json`,
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "try { if ($job.voice) { $synth.SelectVoice([string]$job.voice) }; $synth.SetOutputToWaveFile([string]$job.out); $synth.Speak([string]$job.text) } finally { $synth.Dispose() }",
  ].join("; ");
}

export function parseWindowsVoiceList(stdout: string): Voice[] {
  const voices: Voice[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [name, culture, gender] = line.split("\t").map((part) => part.trim());
    if (!name) continue;
    voices.push({ id: name, label: name, description: [culture, gender].filter(Boolean).join(" — ") || undefined });
  }
  return voices;
}

export type Runner = (file: string, args: string[], timeout: number) => Promise<{ stdout: string }>;

const defaultRun: Runner = (file, args, timeout) => execFileAsync(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });

/** The header above `say -v ?`'s table is localized, so anything without the `name  lang  # sample` shape is ignored. */
export function parseVoiceList(stdout: string): Voice[] {
  const voices: Voice[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^(.+?)\s{2,}(\S+)\s+#\s*(.+)$/.exec(line.trimEnd());
    if (!match) continue;
    const [, name, locale, sample] = match;
    const id = name.trim();
    if (!id) continue;
    voices.push({ id, label: id, description: `${locale} — ${sample.trim()}` });
  }
  return voices;
}

export async function listSystemVoices(run: Runner = defaultRun, platform: string = process.platform): Promise<Voice[]> {
  try {
    if (platform === "win32") return parseWindowsVoiceList((await run(windowsPowerShell(), encodedCommand(LIST_WINDOWS_VOICES), 15_000)).stdout);
    const { stdout } = await run(SAY, ["-v", "?"], 5_000);
    return parseVoiceList(stdout);
  } catch {
    return [];
  }
}

/** WAV written by `say` (22 kHz mono) or by SAPI on Windows; an empty voice id is the system's own default. */
export async function synthesizeSystem(text: string, voiceId: string | undefined, run: Runner = defaultRun, platform: string = process.platform): Promise<Audio> {
  const trimmed = text.trim();
  if (!trimmed) return { bytes: new Uint8Array(), mime: "audio/wav" };
  const dir = await mkdtemp(join(tmpdir(), "openmausbot-say-"));
  const out = join(dir, "utterance.wav");
  try {
    if (platform === "win32") {
      const job = join(dir, "job.json");
      await writeFile(job, JSON.stringify({ text: trimmed, voice: voiceId?.trim() ?? "", out }), "utf8");
      await run(windowsPowerShell(), encodedCommand(windowsSpeakScript(job)), 30_000);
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
