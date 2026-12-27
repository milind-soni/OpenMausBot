// A pull request that changes what phones can see or call says, in its Phones section, whether the phone apps
// (SupaMaus/mausbot-mobile) need a half: a link, a follow-up, or "Not needed" and why. Run by .github/workflows/phones.yml.
// It never asks for the phone work itself, only for the decision, so it cannot block a PR on another repository.
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The desktop UI, the server's routes, the companion that gates phones, and the wire protocol both apps share. */
export const PHONE_FACING = /^(?:src|server\/routes|companion|packages\/phone-protocol)\//;

/** Answers that name no decision. */
const EMPTY_ANSWER = /^(?:n\/?a|none|no|nope|-+|tbd|todo|\.+)\.?$/i;

/** The Phones section's text with template comments removed, or null when the body has no Phones heading. */
export function phonesSection(body) {
  const text = (body ?? "").replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const match = /^##[ \t]+Phones[ \t]*$([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im.exec(text);
  return match ? match[1].trim() : null;
}

/** Why the pull request fails the check, or null when it passes. */
export function phoneHalfProblem(body, files) {
  const facing = files.filter((file) => PHONE_FACING.test(file));
  if (facing.length === 0) return null;
  const answer = phonesSection(body);
  if (answer && !EMPTY_ANSWER.test(answer)) return null;
  const shown = facing.slice(0, 5).join(", ") + (facing.length > 5 ? `, and ${facing.length - 5} more` : "");
  return [
    `This PR changes ${shown}, and its description does not say whether the phone apps need a matching change.`,
    "Add a Phones section to the PR description with one line (editing the description re-runs this check):",
    "  ## Phones",
    "  Phone PR: https://github.com/SupaMaus/mausbot-mobile/pull/<number>",
    "  Follow-up: <what phones still need, and where it is tracked>",
    "  Not needed: <why phones don't need this>",
    answer ? `"${answer}" alone is not enough: say why.` : "",
  ].filter(Boolean).join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  // The checkout is GitHub's merge commit: its first parent is the base, so this is what the PR changes.
  const files = execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const problem = phoneHalfProblem(pr.body, files);
  if (problem) {
    console.log(`::error title=Phones section missing::${problem.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
    process.exit(1);
  }
  console.log("Phones section present, or nothing phone-facing changed.");
}
