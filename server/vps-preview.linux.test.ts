import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { previewScript } from "./vps-preview.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const python = (code: string, input?: Buffer) => spawnSync("python3", ["-I", "-c", code], { input, maxBuffer: 64 * 1024 * 1024 });
const hasPillow = process.platform === "linux" && python("from PIL import Image").status === 0;

/** The script in a real shell, with a stand-in driver. `file` is where it was told to put the picture. */
function preview(picture: Buffer, options: { driver?: string; python?: string; edit?: (script: string) => string } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "omb-vps-preview-"));
  folders.push(folder);
  const driver = join(folder, "it's a driver"), source = join(folder, "source"), asked = join(folder, "asked");
  writeFileSync(source, picture);
  writeFileSync(driver, `#!/bin/sh
[ "$1 $2 $3 $4 $5 $6" = "call get_desktop_state {} --socket /run/cua.sock --screenshot-out-file" ] || exit 9
printf '%s' "$7" > '${asked}'
cat '${source}' > "$7"
${options.driver ?? "echo '{\"a\":\"report\"}'"}
`);
  chmodSync(driver, 0o755);
  const script = previewScript(driver, "/run/cua.sock", options.python ?? "false");
  const ran = spawnSync("/bin/sh", ["-c", options.edit?.(script) ?? script], { maxBuffer: 64 * 1024 * 1024 });
  const file = readFileSync(asked, "utf8");
  return { code: ran.status, stdout: ran.stdout.toString(), stderr: ran.stderr.toString().trim(), file, left: existsSync(file) };
}

describe.skipIf(process.platform !== "linux")("the VPS preview, run by a real shell", () => {
  const picture = randomBytes(3_000_000);

  it.each(["false", "/nowhere/python"])("sends the original picture alone when it cannot be shrunk (%s), and leaves no file", (missing) => {
    const sent = preview(picture, { python: missing });
    expect({ ...sent, stdout: sent.stdout === picture.toString("base64") }).toEqual({ code: 0, stdout: true, stderr: "", file: sent.file, left: false });
  });

  it("gives every capture a file of its own", () => {
    const [first, second] = [preview(picture), preview(picture)];
    expect(first.file).toMatch(/^\/tmp\/openmausbot-vps-preview-\d+\.png$/u);
    expect(second.file).not.toBe(first.file);
  });

  it("answers with the driver's own words and status when the capture fails, sends nothing and leaves no file", () => {
    expect(preview(picture, { driver: "echo 'no display' >&2; exit 3" })).toMatchObject({ code: 3, stdout: "", stderr: "no display", left: false });
  });

  it("ends a driver that hangs, says so and leaves no file", () => {
    const hung = preview(picture, { driver: "exec sleep 30", edit: (script) => script.replace("timeout -k 1 20 ", "timeout -k 1 0.3 ") });
    expect(hung).toMatchObject({ code: 124, stdout: "", stderr: "Cua Driver get_desktop_state timed out", left: false });
  });

  it("has removed the file before the picture is sent", () => {
    const sent = preview(picture, { edit: (script) => script.replace("printf '%s' \"$frame\"", '[ -e "$shot" ] && echo still-there || echo removed') });
    expect(sent.stdout).toBe("removed\n");
  });

  it.skipIf(!hasPillow).each([
    { width: 2560, height: 1600, size: [1280, 800] },
    { width: 1600, height: 2560, size: [800, 1280] },
    { width: 320, height: 200, size: [320, 200] },
  ])("sends $width x $height as a JPEG at quality 70, within 1280 pixels and never enlarged", ({ width, height, size }) => {
    const original = python(`from PIL import Image; import sys; Image.effect_noise((${width}, ${height}), 64).convert("RGBA").save(sys.stdout.buffer, format="PNG")`).stdout;
    const jpeg = Buffer.from(preview(original, { python: "python3" }).stdout, "base64");
    const decoded = python([
      "from PIL import Image",
      "import io, json, sys",
      "image = Image.open(io.BytesIO(sys.stdin.buffer.read()))",
      "image.load()",
      "reference = io.BytesIO()",
      "Image.new('RGB', (1, 1)).save(reference, format='JPEG', quality=70)",
      "print(json.dumps(dict(format=image.format, size=image.size, mode=image.mode, quality70=image.quantization == Image.open(reference).quantization)))",
    ].join("\n"), jpeg);
    expect(JSON.parse(decoded.stdout.toString())).toEqual({ format: "JPEG", size, mode: "RGB", quality70: true });
    expect(jpeg.length).toBeLessThan(original.length / 2);
  });
});
