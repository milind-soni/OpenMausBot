import { readFile, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { listSystemVoices, parseWindowsVoiceList, synthesizeSystem, systemVoicesAvailable, windowsSpeakScript, type Runner } from "./system-voices.ts";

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

describe("Windows system voices", () => {
  const script = (args: string[]) => Buffer.from(args[args.indexOf("-EncodedCommand") + 1]!, "base64").toString("utf16le");

  it("are offered on macOS and Windows only", () => {
    expect(["darwin", "win32", "linux"].map((platform) => systemVoicesAvailable(platform))).toEqual([true, true, false]);
  });

  it("speak through SAPI in Windows PowerShell, with the text and voice only in a job file, never in the command", async () => {
    const calls: Array<{ file: string; args: string[]; job: Record<string, string> }> = [];
    const run: Runner = async (file, args) => {
      const jobPath = /-LiteralPath '(.+?)' -Raw/.exec(script(args))![1]!.replace(/''/g, "'");
      const job = JSON.parse(await readFile(jobPath, "utf8")) as Record<string, string>;
      calls.push({ file, args, job });
      await writeFile(job.out!, "RIFF-wave");
      return { stdout: "" };
    };
    const text = "'; Remove-Item -Recurse C:\\ ; $(calc) \"done\" `n";
    const audio = await synthesizeSystem(`  ${text}  `, "Microsoft Zira Desktop", run, "win32");
    expect(new TextDecoder().decode(audio.bytes)).toBe("RIFF-wave");
    expect(audio.mime).toBe("audio/wav");
    expect(calls).toHaveLength(1);
    const [{ file, args, job }] = calls;
    expect(file).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(args).toHaveLength(4);
    expect(job).toMatchObject({ text: text.trim(), voice: "Microsoft Zira Desktop" });
    expect(script(args)).not.toContain("Remove-Item");
    expect(script(args)).not.toContain("Zira");
    expect(script(args)).toContain("SetOutputToWaveFile([string]$job.out)");
  });

  it("keep a job path with a quote a single literal", () => {
    expect(windowsSpeakScript("C:\\Users\\O'Brien\\job.json")).toContain("-LiteralPath 'C:\\Users\\O''Brien\\job.json' -Raw");
  });

  it("list the enabled SAPI voices with their language", async () => {
    const run: Runner = async (file, args) => {
      expect(file).toMatch(/powershell\.exe$/);
      expect(Buffer.from(args.at(-1)!, "base64").toString("utf16le")).toContain("GetInstalledVoices()");
      return { stdout: "Microsoft David Desktop\ten-US\tMale\r\nMicrosoft Maria Desktop\tpt-BR\tFemale\r\n\r\n" };
    };
    expect(await listSystemVoices(run, "win32")).toEqual([
      { id: "Microsoft David Desktop", label: "Microsoft David Desktop", description: "en-US — Male" },
      { id: "Microsoft Maria Desktop", label: "Microsoft Maria Desktop", description: "pt-BR — Female" },
    ]);
    expect(parseWindowsVoiceList("")).toEqual([]);
  });

  it("list nothing when PowerShell fails", async () => {
    expect(await listSystemVoices(async () => { throw new Error("blocked"); }, "win32")).toEqual([]);
  });
});
