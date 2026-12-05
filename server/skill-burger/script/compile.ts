// EXPERIMENT: a saved Skill Burger as a psychoscript program. Each step becomes one line of plain JavaScript: work with side
// effects (an app action, a command, a page, a file) is a call to a `step.*` host function, which runs it once; a step that
// needs the bot (an AI step, a decide step that weighs something, work handed to teammates) is an `ask.*` durable call,
// where the run saves itself and waits. Conditions, cases and values piped between steps are ordinary JavaScript in the
// program, so a person or a bot can read the result, and edit it to loop or branch beyond what a step list can say.
// Values are never spliced into the source as text: every literal goes through JSON.stringify, and names are the
// format's own (step ids and arg names are already [a-z0-9_]).
import type { Workflow, WorkflowRef, WorkflowStep, WorkflowText } from "../../../shared/skill-burger/format.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isRef = (value: unknown): value is WorkflowRef => isRecord(value)
  && (typeof value.$arg === "string" || typeof value.$step === "string")
  && Object.keys(value).every((key) => key === "$arg" || key === "$step" || key === "path");

/** A value of the format, references and all, as a JavaScript expression over `args` and `out`. */
export function expression(value: unknown): string {
  if (isRef(value)) {
    if ("$arg" in value) return `args[${JSON.stringify(value.$arg)}]`;
    return `pick(out[${JSON.stringify(value.$step)}], ${JSON.stringify(value.path ?? "")})`;
  }
  if (Array.isArray(value)) return `[${value.map(expression).join(", ")}]`;
  if (isRecord(value)) return `{ ${Object.entries(value).map(([key, inner]) => `${JSON.stringify(key)}: ${expression(inner)}`).join(", ")} }`;
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/** Text with gaps filled, as an expression: plain text as it is, parts joined. */
function textExpression(value: WorkflowText): string {
  return typeof value === "string" ? JSON.stringify(value) : `text([${value.map(expression).join(", ")}])`;
}

/** What every program starts with: the helpers the compiled lines use, written in the program itself. */
export const PRELUDE = `const out = {}
function pick(value, path) {
  if (!path) return value
  let current = value
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined
    current = Array.isArray(current) ? current[Number(part)] : current[part]
  }
  return current
}
function asText(value) { return value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value) }
function asNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN
  const number = Number(value)
  return Number.isFinite(number) ? number : NaN
}
function holds(left, op, right) {
  switch (op) {
    case "exists": return left !== undefined && left !== null && left !== "" && !(Array.isArray(left) && left.length === 0)
    case "eq": return asText(left) === asText(right)
    case "ne": return asText(left) !== asText(right)
    case "gt": return asNumber(left) > asNumber(right)
    case "lt": return asNumber(left) < asNumber(right)
    default: return false
  }
}
function text(parts) { return parts.map(asText).join("") }
function checked(id, label, value, rule) {
  if (!holds(pick(value, rule.path), rule.op, rule.value)) throw new Error(label + " didn't pass its check")
  return value
}
`;

/** The call that does one step, as an expression whose value is the step's output. */
function callOf(step: WorkflowStep): string {
  const id = JSON.stringify(step.id);
  const timeout = step.timeoutMs ? `, timeoutMs: ${step.timeoutMs}` : "";
  switch (step.kind) {
    case "shell":
      return `await step.shell(${id}, { command: ${JSON.stringify(step.run)}${step.cwd ? `, cwd: ${JSON.stringify(step.cwd)}` : ""}${step.stdin ? `, stdin: ${expression(step.stdin)}` : ""}, where: ${JSON.stringify(step.where === "vm" ? "vm" : "bot")}${timeout} })`;
    case "app":
      return `await step.app(${id}, { app: ${JSON.stringify(step.app)}, tool: ${JSON.stringify(step.tool)}, args: ${expression(step.args)}${step.account ? `, account: ${JSON.stringify(step.account)}` : ""}${timeout} })`;
    case "browser":
      return `await step.browser(${id}, { url: ${expression(step.url)}${step.where === "vm" ? ', where: "vm"' : ""}${timeout} })`;
    case "file":
      return `await step.file(${id}, { path: ${JSON.stringify(step.path)}, content: ${expression(step.content)}${timeout} })`;
    case "ai":
      return `await ask.ai(${id}, { label: ${JSON.stringify(step.label)}, prompt: ${JSON.stringify(step.prompt)}${step.input ? `, input: ${expression(step.input)}` : ""} })`;
    case "delegate":
      return `await ask.team(${id}, { label: ${JSON.stringify(step.label)}, consult: ${step.consult === true}, tasks: [${step.tasks.map((task) => `{ bot: ${JSON.stringify(task.bot)}, message: ${textExpression(task.message)}${task.doneWhen ? `, doneWhen: ${JSON.stringify(task.doneWhen)}` : ""} }`).join(", ")}] })`;
    case "computer":
      throw new Error(`computer step ${step.id}: not in the prototype yet`);
    case "decide": {
      const rules = (step.rules ?? []).map((rule) => `holds(pick(out[${JSON.stringify(rule.$step)}], ${JSON.stringify(rule.path ?? "")}), ${JSON.stringify(rule.op)}, ${expression(rule.value)}) ? ${JSON.stringify(rule.case)}`);
      const fallback = step.otherwise ? JSON.stringify(step.otherwise)
        : step.prompt ? `(await ask.decide(${id}, { label: ${JSON.stringify(step.label)}, prompt: ${JSON.stringify(step.prompt)}, cases: ${JSON.stringify(step.cases)}${step.input ? `, input: ${expression(step.input)}` : ""} }))`
          : "null";
      return `{ case: ${[...rules, fallback].join("\n    : ")} }`;
    }
  }
}

/** One step as program lines: its condition, its call, its check. */
function stepLines(step: WorkflowStep): string[] {
  const rule = step.check && step.check !== true ? step.check.rule : undefined;
  const call = callOf(step);
  const value = rule ? `checked(${JSON.stringify(step.id)}, ${JSON.stringify(step.label)}, ${call}, ${JSON.stringify(rule)})` : call;
  const lines = [`// ${step.label.replace(/\s+/g, " ")}`, `out[${JSON.stringify(step.id)}] = ${value}`];
  if (!step.when) return lines;
  const when = step.when;
  const test = `holds(pick(out[${JSON.stringify(when.$step)}], ${JSON.stringify(when.path ?? "")}), ${JSON.stringify(when.op)}, ${expression(when.value)})`;
  return [`if (${test}) {`, ...lines.map((line) => `  ${line}`), "}"];
}

/** A saved Skill Burger as the program that runs it. The program's result is what every step left, by step id. */
export function compileWorkflow(workflow: Workflow): string {
  return [`// ${workflow.summary.replace(/\s+/g, " ")}`, PRELUDE, ...workflow.steps.flatMap(stepLines), "return out", ""].join("\n");
}
