// Notarizes every file given, all at once, and fails unless Apple accepts each one (release.yml). Apple refuses a
// request (an agreement to accept, a bad key) with a non-zero exit: its output and exit code are printed, so the step
// says why, with Apple's own log when the submission got an id.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** `notarytool <args>`: its exit code and everything it printed. */
function notarytool(args) {
  const { RUNNER_TEMP, APPLE_API_KEY_ID, APPLE_API_ISSUER_ID } = process.env;
  return new Promise((done) => {
    const child = spawn("xcrun", ["notarytool", ...args, "--key", `${RUNNER_TEMP}/notary.p8`, "--key-id", APPLE_API_KEY_ID ?? "", "--issuer", APPLE_API_ISSUER_ID ?? ""]);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
    child.on("error", (error) => done({ code: 1, output: `${output}${error.message}\n` }));
    child.on("close", (code) => done({ code: code ?? 1, output }));
  });
}

/** Submits every file at the same time and returns those Apple did not accept. Each file's lines are printed together. */
export async function notarizeAll(files, { run = notarytool, print = console.log } = {}) {
  if (files.length === 0) throw new Error("no files to notarize");
  const accepted = await Promise.all(files.map(async (file) => {
    const { code, output } = await run(["submit", file, "--wait"]);
    if (code === 0 && /status: Accepted/.test(output)) {
      print(`${file}\n${output.trimEnd().split("\n").slice(-2).join("\n")}`);
      return true;
    }
    const lines = [output.trimEnd(), `::error::notarization not Accepted for ${file} (notarytool exit code ${code})`];
    const id = /^ *id: *([0-9A-Fa-f-]+) *$/m.exec(output)?.[1];
    if (id) {
      const log = await run(["log", id]);
      lines.push(`notarytool log ${id}:`, log.output.trimEnd());
      if (log.code !== 0) lines.push(`could not fetch the notarization log for ${id}`);
    }
    print(lines.join("\n"));
    return false;
  }));
  return files.filter((_, index) => !accepted[index]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const refused = await notarizeAll(process.argv.slice(2));
  if (refused.length > 0) process.exit(1);
}
