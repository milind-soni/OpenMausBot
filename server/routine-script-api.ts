// The script API a routine's script is written against (server/routine-script.ts), in one place: trigger_info
// action=script gives it to the bot, and docs/routine-scripts.md is kept to it.
export const SCRIPT_API = [
  "A routine can carry a script: JavaScript run on each tick with no AI, so a check that usually finds nothing costs no AI tokens.",
  "It is the body of an async function. Globals: state (what the last run kept, null at first), now (epoch ms), runs (earlier runs), args (the routine's script_args), input = { state, now, runs, args }.",
  "Tools, each awaited: tools.app(app, tool, args, account?) calls a connected app's tool (a Composio slug such as GITHUB_LIST_WORKFLOW_RUNS) and returns its data;",
  "tools.shell(command, { cwd, where }) runs a command in the bot's box, or on its cloud computer with where: \"vm\", and returns { ok, output } or throws on a failure;",
  "tools.browser.open(url), .click(target), .fill(target, text), .text(target?), .snapshot(), .eval(js), .url(), .title(), .wait({ text, target, ms }) drive the bot's browser;",
  "fetch(url, { method, headers, body }) reaches http(s) addresses and returns { status, headers, text(), json() }.",
  "console.log lines show as the routine's last output. Limits: 30 s per run, 32 KB of code and of output, 64 KB of state.",
  "Return nothing to stay quiet; or { state } to keep JSON for the next run; { done: true } to end the routine; { send: { prompt } } to wake the bot once with that text after the routine's instructions. At most one send per run; a send held back (an AI run already going, or the day's AI runs used up) keeps neither state nor done, so the next run sends again.",
  "Call tools by name (tools.app, tools.shell, tools.browser.open, fetch): the tools a script uses are read from its code and shown to the person before it runs, and only those reach it. A script never asks the AI (no ask.ai, ask.decide or vm.job) and never changes routines.",
  "Example: const r = await tools.app(\"github\", \"GITHUB_LIST_WORKFLOW_RUNS_FOR_A_REPOSITORY\", { owner: \"acme\", repo: \"web\", per_page: 1 }); const run = r.workflow_runs?.[0]; if (!run || run.id === state?.seen || run.conclusion !== \"failure\") return { state: { seen: run?.id ?? state?.seen } }; return { state: { seen: run.id }, send: { prompt: `CI failed: ${run.html_url}` } };",
].join(" ");
