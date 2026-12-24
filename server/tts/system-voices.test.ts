import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { parseVoiceList, parseWindowsVoices, listSystemVoices, synthesizeSystem, systemVoicesAvailable, type Runner } from "./system-voices.ts";

it("keeps the Mac locale separate from the sample and Windows gender separate from locale", () => {
  expect(parseVoiceList("Thomas   fr_FR   # Bonjour")).toEqual([
    { id: "Thomas", label: "Thomas", locale: "fr_FR", description: "fr_FR — Bonjour" },
  ]);
  expect(parseWindowsVoices(JSON.stringify({ name: "Alex", gender: "Male" }))).toEqual([
    { id: "Alex", label: "Alex", description: "Male" },
  ]);
});

describe("synthesizeSystem", () => {
  it("passes the text after `--`, so text that looks like an option is spoken, never parsed", async () => {
    for (const text of ["--input-file=/etc/hosts", "--output-file=/tmp/victim", "- item", "-v Alex", "hello"]) {
      const calls: string[][] = [];
      const run: Runner = async (_file, args) => {
        calls.push(args);
        await writeFile(args[args.indexOf("-o") + 1], "RIFF");
        return { stdout: "" };
      };
      await synthesizeSystem(`  ${text}  `, "Samantha", run, "darwin");
      expect(calls).toHaveLength(1);
      expect(calls[0].slice(-2), text).toEqual(["--", text]);
      expect(calls[0].filter((arg) => arg.startsWith("--input-file") || arg.startsWith("--output-file")).length, text)
        .toBe(text.startsWith("--") ? 1 : 0);
    }
  });
});

describe("Windows' own voices", () => {
  it("are on offer on Windows as on a Mac, and nowhere else", () => {
    expect(systemVoicesAvailable("darwin")).toBe(true);
    expect(systemVoicesAvailable("win32")).toBe(true);
    expect(systemVoicesAvailable("linux")).toBe(false);
  });

  it("are listed through Windows PowerShell's speech synthesizer, one voice or many", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const answers = [
      JSON.stringify([{ name: "Microsoft Zira Desktop", culture: "en-US", gender: "Female" }, { name: "Microsoft Maria Desktop", culture: "pt-BR", gender: "Female" }]),
      JSON.stringify({ name: "Microsoft David Desktop", culture: "en-US", gender: "Male" }),
      "",
      "not json",
    ];
    const run: Runner = async (file, args) => {
      calls.push({ file, args });
      return { stdout: answers[calls.length - 1] };
    };
    expect(await listSystemVoices(run, "win32")).toEqual([
      { id: "Microsoft Zira Desktop", label: "Microsoft Zira Desktop", locale: "en-US", description: "en-US — Female" },
      { id: "Microsoft Maria Desktop", label: "Microsoft Maria Desktop", locale: "pt-BR", description: "pt-BR — Female" },
    ]);
    expect(await listSystemVoices(run, "win32")).toEqual([{ id: "Microsoft David Desktop", label: "Microsoft David Desktop", locale: "en-US", description: "en-US — Male" }]);
    expect(await listSystemVoices(run, "win32")).toEqual([]);
    expect(await listSystemVoices(run, "win32")).toEqual([]);
    expect(calls[0].file).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    const encoded = calls[0].args[calls[0].args.indexOf("-EncodedCommand") + 1];
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toContain("GetInstalledVoices()");
  });

  it("list nothing when PowerShell fails", async () => {
    expect(await listSystemVoices(async () => { throw new Error("blocked"); }, "win32")).toEqual([]);
  });

  it("speak text that looks like code as words: the text and voice reach PowerShell in a file, never on its command line", async () => {
    const text = `'; Remove-Item C:\\ -Recurse; "$(whoami)" ‘quoted’ — olá`;
    let request: { text: string; voice: string; out: string } | undefined;
    let script = "";
    const run: Runner = async (file, args) => {
      expect(file).toMatch(/powershell\.exe$/);
      expect(args.join(" ")).not.toContain("whoami");
      expect(args.join(" ")).not.toContain("Zira");
      script = await readFile(args[args.indexOf("-File") + 1], "utf8");
      request = JSON.parse(await readFile(args[args.indexOf("-Request") + 1], "utf8"));
      await writeFile(request!.out, "RIFF");
      return { stdout: "" };
    };
    const audio = await synthesizeSystem(`  ${text}  `, "Microsoft Zira Desktop", run, "win32");
    expect(request).toMatchObject({ text, voice: "Microsoft Zira Desktop" });
    expect(script).toContain("SetOutputToWaveFile");
    expect(new TextDecoder().decode(audio.bytes)).toBe("RIFF");
    expect(audio.mime).toBe("audio/wav");
  });
});

// What a Windows runner checks with no speakers: the scripts run in Windows PowerShell 5.1 and its voices write a WAV.
describe.runIf(process.platform === "win32")("Windows' own voices in Windows PowerShell", () => {
  const loud: Runner = (file, args, timeout) =>
    promisify(execFile)(file, args, { timeout, windowsHide: true }).catch((error: { message: string; stderr?: string }) => {
      throw new Error(`${error.message}\n${error.stderr ?? ""}`);
    });

  it("are listed, and read text that looks like code into a WAV", async () => {
    const voices = await listSystemVoices(loud);
    const audio = await synthesizeSystem(`It's "quoted" — and $(Get-Date) stays words`, voices[0]?.id ?? "", loud);
    expect(new TextDecoder().decode(audio.bytes.slice(0, 4))).toBe("RIFF");
    expect((await synthesizeSystem("A voice that is gone reads in the default one.", "No Such Voice", loud)).bytes.length).toBeGreaterThan(44);
  }, 120_000);
});

it("keeps a long Mac voice name separated by one space and removes repeated IDs", async () => {
  const voice = "Aman (English (India)) en_IN    # Hi.";
  const list = await listSystemVoices(async () => ({ stdout: [voice, voice].join("\n") }), "darwin");
  expect(list.map(v => v.id)).toEqual(["Aman (English (India))"]);
});
