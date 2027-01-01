import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { chooseWorkflow, draftView } from "../../shared/skill-burger/draft-view.ts";
import { draftFromLayersWithTargets, draftWorkflow } from "../../shared/skill-burger/draft.ts";
import type { FileTargetBindings } from "../../shared/skill-burger/file-target.ts";
import { workflowSchema, type Workflow } from "../../shared/skill-burger/format.ts";
import { burgerLayers, type RunMessage } from "../../shared/skill-burger/layers.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createExecutors } from "./executors.ts";
import { createSkillBurgerRoutes } from "./routes.ts";
import { startRun, type RunDeps } from "./runner.ts";
import { readWorkflowSkill, saveWorkflowSkill } from "./store.ts";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
const content = "First, collect the findings. Then publish the finished report.";
const conversation = "/Users/ana/task-workspaces/ae3a6bd7-afb4-4ad1-909b-5a7b6d887ac9/a48d8ea2-161f-4ca1-a80c-0591f3082283";

const recorded = (path: string): RunMessage[] => [
  { id: "ask", role: "user", kind: "text", text: "Write report.txt and copy it to the archive." },
  { id: "write", role: "bot", kind: "activity", tool: { name: "Write", ok: true, input: JSON.stringify({ file_path: path, content }) } },
  { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `cp "${path}" archive.txt` }) } },
];

const depsIn = (cwd: string): RunDeps => ({
  exec: createExecutors({ botId: "lead", cwd, internal: async () => { throw new Error("unexpected internal call"); } }),
  events: { started() {}, ended() {} }, save() {},
});

it.skipIf(process.platform === "win32").each(["'", '"'])("normalizes a recorded task-workspace target before binding its %s-quoted copy", async (quote) => {
  const root = mkdtempSync(join(tmpdir(), "burger-workspace-file-target-"));
  roots.push(root);
  const path = `${conversation}/README`;
  const messages = recorded(path);
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "./README" and copy it to the archive.' };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `cp ${quote}${path}${quote} archive.txt` }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "workspace-file", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { text: "selected README" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "selected README"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, "README"))).toBe(false);
});

it.skipIf(process.platform === "win32").each([
  { path: "./README", operand: "'README'" },
  { path: "./README", operand: '"README"' },
  { path: "./README", operand: "README" },
  { path: "README", operand: "'./README'" },
  { path: "README", operand: '"./README"' },
  { path: "README", operand: "./README" },
  { path: "README", operand: "'./README'", absolute: true },
  { path: "README", operand: '"./README"', selected: "-selected README" },
  { path: "README", operand: "'README'", selected: "-selected README" },
  { path: "./README", operand: "README", command: "cp --" },
  { path: "./reports/README", operand: "'reports/./README'", named: "README", prefix: "reports/" },
  { path: "./reports/README", operand: "'reports/README'", named: "README", prefix: "reports/" },
  { path: "[r]eports/README", operand: "'[r]eports/README'", named: "README", prefix: "[r]eports/" },
])("shares the saved file binding across ./ aliases ($path, $operand, $absolute, $selected, $command)", async ({ path, operand, absolute, selected = "selected README", command = "cp", named = path, prefix = "" }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-alias-"));
  roots.push(root);
  mkdirSync(join(root, prefix), { recursive: true });
  writeFileSync(join(root, path), "stale recorded file");
  const messages = recorded(path);
  messages[0] = { id: "ask", role: "user", kind: "text", text: `Write "${named}" and copy it to the archive.` };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `${command} ${operand} archive.txt` }) } };
  const draft = draftWorkflow(messages)!;
  const saved = saveWorkflowSkill({ root, name: "alias", origin: "lead", botIds: ["lead"], workflow: draft.workflow, fileTargets: draft.fileTargets });
  if ("error" in saved) throw new Error(saved.error);
  const { workflow, fileTargets } = readWorkflowSkill(saved.name, root)!;
  expect(workflow.args).toEqual({ text: { default: named, label: "text" } });
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path });
  expect(fileTargets).toEqual(draft.fileTargets);
  const filename = absolute ? join(root, selected) : selected;
  expect(await startRun({ name: saved.name, botId: "lead", threadId: "current", sha256: saved.sha256, workflow, fileTargets, args: { text: filename } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, prefix, selected), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  expect(readFileSync(join(root, path), "utf8")).toBe("stale recorded file");
});

it.skipIf(process.platform === "win32").each([
  { operand: "'reports/README'", cwd: undefined },
  { operand: "'README'", cwd: "reports" },
])("does not alias a file in another directory ($operand, $cwd)", async ({ operand, cwd }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-directory-"));
  roots.push(root);
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, "reports/README"), "independent report");
  const messages = recorded("./README");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "./README" and copy the independent report to the archive.' };
  const layers = burgerLayers(messages).map((layer) => layer.kind === "shell" ? { ...layer, args: { ...layer.args, command: `cp ${operand} archive.txt`, ...(cwd ? { cwd } : {}) } } : layer);
  const { workflow, fileTargets } = draftFromLayersWithTargets(layers, messages[0]!.text!, "Copy the independent report");
  expect(await startRun({ name: "independent", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { text: "selected README" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "selected README"), "utf8")).toBe(content);
  expect(readFileSync(join(root, cwd ?? "", "archive.txt"), "utf8")).toBe("independent report");
  expect(readFileSync(join(root, "reports/README"), "utf8")).toBe("independent report");
});

it.skipIf(process.platform === "win32")("preserves an unquoted copy operand's directory glob", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-glob-"));
  roots.push(root);
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, "reports/selected README"), "independent report");
  const messages = recorded("[r]eports/README");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "README" and copy the independent report to the archive.' };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: "cp [r]eports/README archive.txt" }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "glob", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { text: "selected README" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "[r]eports/selected README"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe("independent report");
  expect(readFileSync(join(root, "reports/selected README"), "utf8")).toBe("independent report");
});

it.each(["'", '"', ""])("keeps an alias literal when the preceding write has no file input (%s)", (quote) => {
  const messages = recorded("README");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "./README" and copy it to the archive.' };
  const command = `cp ${quote}./README${quote} archive.txt`;
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "README" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it.each([
  { command: `bash -c '${conversation}/README'`, normalized: "bash -c './README'" },
  { command: `python -c 'print("${conversation}/README")'`, normalized: 'python -c \'print("./README")\'' },
  { command: `cp '${conversation}/READ'ME archive.txt`, normalized: "cp './READ'ME archive.txt" },
])("keeps a normalized task-workspace target literal for unsupported consumers ($normalized)", ({ command, normalized }) => {
  const messages = recorded(`${conversation}/README`);
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "./README" and run the command.' };
  messages[2] = { id: "code", role: "bot", kind: "activity", tool: { name: "mcp__computer__exec", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "./README" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: normalized });
});

it.skipIf(process.platform === "win32").each([
  { path: "a$b.txt", operand: "'a$b.txt'", named: "a$b.txt", prefix: "" },
  { path: "a`b.txt", operand: "'a`b.txt'", named: "a`b.txt", prefix: "" },
  { path: "reports/$cache/a$b.txt", operand: "'reports/$cache/a$b.txt'", named: "a$b.txt", prefix: "reports/$cache/" },
  { path: "a$b.txt", operand: '"a\\$b.txt"', named: "a$b.txt", prefix: "" },
  { path: "a`b.txt", operand: '"a\\`b.txt"', named: "a`b.txt", prefix: "" },
])("binds a quoted file operand before escaping its literal fragments ($operand)", async ({ path, operand, named, prefix }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-quoted-file-target-"));
  roots.push(root);
  const messages = recorded(path);
  messages[0] = { id: "ask", role: "user", kind: "text", text: `Write "${named}" and copy it to the archive.` };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `cp ${operand} archive.txt` }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  const selected = "new $literal` report.txt";
  expect(await startRun({ name: "quoted-file", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { text: selected } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, prefix, selected), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, path))).toBe(false);
});

it.skipIf(process.platform === "win32").each(["'", '"'])("keeps an unrelated %s-quoted archive path fixed when the input changes", async (quote) => {
  const root = mkdtempSync(join(tmpdir(), "burger-fixed-archive-"));
  roots.push(root);
  mkdirSync(join(root, "archive"));
  const messages = recorded("report.txt");
  const command = `cp 'report.txt' ${quote}archive/report.txt${quote}`;
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "fixed-archive", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets,
    args: { file: "selected source.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "archive", "report.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, "archive", "selected source.txt"))).toBe(false);
});

it.skipIf(process.platform === "win32")("keeps a longer quoted destination as an independent input", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-quoted-file-inputs-"));
  roots.push(root);
  const messages = recorded("report.txt");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write report.txt and copy it to "archive report.txt".' };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: "cp 'report.txt' 'archive report.txt'" }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "quoted-inputs", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets,
    args: { file: "selected source.txt", text: "selected archive.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "selected source.txt"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "selected archive.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, "archive selected source.txt"))).toBe(false);
});

it.each(["bash -c 'a$b.txt'", 'python -c \'print("a$b.txt")\''])("keeps a quoted file target literal when the shell consumes it as code (%s)", (command) => {
  const messages = recorded("a$b.txt");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "a$b.txt" and run the command.' };
  messages[2] = { id: "code", role: "bot", kind: "activity", tool: { name: "mcp__computer__exec", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "a$b.txt" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it.skipIf(process.platform === "win32").each([
  { path: "README", operand: "README", prefix: "" },
  { path: "README", operand: "./README", prefix: "" },
  { path: "reports/README", operand: "reports/README", prefix: "reports/" },
  { path: "README", operand: "'./README'", prefix: "" },
  { path: "reports/README", operand: '"reports/README"', prefix: "reports/" },
  { path: "reports/README", operand: "./reports/README", prefix: "", named: "reports/README" },
])("keeps an extensionless target aligned with its shell operand $operand", async ({ path, operand, prefix, named = "README" }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-extensionless-target-"));
  roots.push(root);
  const messages = recorded(path);
  messages[0] = { id: "ask", role: "user", kind: "text", text: `Write "${named}" and copy it to the archive.` };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `cp ${operand} archive.txt` }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "extensionless", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { text: "NOTES 2026" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, prefix, "NOTES 2026"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, path))).toBe(false);
});

it.each(["bash -c 'README'", 'python -c \'print("README")\''])("keeps an extensionless target literal when the shell consumes it as code (%s)", (command) => {
  const messages = recorded("reports/README");
  messages[0] = { id: "ask", role: "user", kind: "text", text: 'Write "README" and run the command.' };
  messages[2] = { id: "code", role: "bot", kind: "activity", tool: { name: "mcp__computer__exec", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "reports/README" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it.skipIf(process.platform === "win32").each([
  { name: "a plain filename", source: "report.txt", prefix: "", override: true },
  { name: "a filename under a fixed folder", source: "reports/report.txt", prefix: "reports/", override: true },
  { name: "the recorded conversation's folder", source: `${conversation}/reports/report.txt`, prefix: "./reports/", override: true },
  { name: "the saved default", source: "report.txt", prefix: "", override: false },
])("writes and consumes the same selected target for $name", async ({ source, prefix, override }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-targets-"));
  roots.push(root);
  const messages = recorded(source);
  const draft = draftWorkflow(messages)!;
  const chosen = chooseWorkflow(draft.workflow, { inputs: { file: { name: "report" } } }, draft.fileTargets);
  if ("error" in chosen) throw new Error(chosen.error);
  const saved = saveWorkflowSkill({ root, name: "archive-report", origin: "lead", botIds: ["lead"], ...chosen });
  if ("error" in saved) throw new Error(saved.error);
  const { workflow, fileTargets } = readWorkflowSkill(saved.name, root)!;
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: `${prefix}report.txt` });
  const filename = override ? "current report.txt" : "report.txt";
  const result = await startRun({ name: saved.name, botId: "lead", threadId: "current", sha256: saved.sha256, workflow, fileTargets, ...(override ? { args: { report: filename } } : {}) }, depsIn(root));
  expect(result).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, prefix, filename), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  if (override) expect(existsSync(join(root, prefix, "report.txt"))).toBe(false);
  expect(workflow.args).toEqual({ report: { default: "report.txt", label: "file" } });
  const detail = draftView(workflow, draft.layers, messages, fileTargets).steps[0]!.detail;
  expect(typeof detail).toBe("string");
  if (override) expect(detail).toBe(`${prefix}{report}`);
});

it("still rejects a selected file target outside the conversation before writing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-boundary-"));
  roots.push(root);
  const cwd = join(root, "conversation");
  mkdirSync(cwd);
  const { workflow, fileTargets } = draftWorkflow(recorded("report.txt"))!;
  const result = await startRun({ name: "archive-report", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { file: "../outside.txt" } }, depsIn(cwd));
  expect(result).toMatchObject({ ok: false, error: { type: "step_failed", step: "s1", message: expect.stringContaining("only inside this conversation's folder") } });
  expect(existsSync(join(root, "outside.txt"))).toBe(false);
  expect(existsSync(join(cwd, "report.txt"))).toBe(false);
  expect(existsSync(join(cwd, "archive.txt"))).toBe(false);
});

it.each([
  { value: "saved report.txt", labelled: true }, { value: "README", labelled: true },
  { value: "saved report.txt", labelled: false }, { value: "README", labelled: false },
])("keeps a file-only input after saving $value with labelled=$labelled", async ({ value, labelled }) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-choice-"));
  roots.push(root);
  const draft = draftWorkflow(recorded("reports/report.txt"))!;
  if (!labelled) delete draft.workflow.args.file!.label;
  const chosen = chooseWorkflow(draft.workflow, { skip: ["s2"], inputs: { file: { name: "output", value } } }, draft.fileTargets);
  if ("error" in chosen) throw new Error(chosen.error);
  expect(chosen.workflow.args).toEqual({ output: { default: value, ...(labelled ? { label: "file" } : {}) } });
  expect(chosen.workflow.steps[0]).toMatchObject({ kind: "file", path: `reports/${value}` });
  const saved = saveWorkflowSkill({ root, name: "file-only", origin: "lead", botIds: ["lead"], ...chosen });
  if ("error" in saved) throw new Error(saved.error);
  const { workflow, fileTargets } = readWorkflowSkill(saved.name, root)!;
  for (const args of [undefined, { output: "current report.txt" }]) {
    const result = await startRun({ name: saved.name, botId: "lead", threadId: "current", sha256: saved.sha256, workflow, fileTargets, args }, depsIn(root));
    expect(result).toMatchObject({ ok: true, status: "ok" });
    expect(readFileSync(join(root, "reports", args?.output ?? value), "utf8")).toBe(content);
  }
  expect(existsSync(join(root, "reports", "report.txt"))).toBe(false);
});

it("keeps another step's target literal when a bound input takes the same saved default", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-explicit-"));
  roots.push(root);
  const workflow = workflowSchema.parse({ version: 1, summary: "Write and archive a report", args: { file: { default: "report.txt", label: "file" } }, steps: [
    { id: "s1", kind: "file", label: "Report", path: "report.txt", content },
    { id: "s2", kind: "file", label: "Fixed archive", path: "archive.txt", content: "archive" },
  ] });
  const chosen = chooseWorkflow(workflow, { inputs: { file: { value: "archive.txt" } } }, { s1: [{ $arg: "file" }] });
  if ("error" in chosen) throw new Error(chosen.error);
  expect(chosen.fileTargets).toEqual({ s1: [{ $arg: "file" }] });
  expect(await startRun({ name: "explicit", botId: "lead", threadId: "current", sha256: "test", ...chosen, args: { file: "selected.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "selected.txt"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe("archive");
  expect(workflow.steps.map((step) => step.kind === "file" && step.path)).toEqual(["report.txt", "archive.txt"]);
});

it.each(["", "a".repeat(1_001)])("refuses a saved file input that loses its usable target (%#. case)", (value) => {
  const workflow = workflowSchema.parse({ version: 1, summary: "Write two reports", args: { file: { default: "report.txt" }, archive: { default: "archive.txt" } }, steps: [
    { id: "s1", kind: "file", label: "Report", path: "report.txt", content },
    { id: "s2", kind: "file", label: "Archive", path: "archive.txt", content },
  ] });
  expect(chooseWorkflow(workflow, { inputs: { file: { value } } }, { s1: [{ $arg: "file" }], s2: [{ $arg: "archive" }] })).toHaveProperty("error");
  expect(workflow.steps[0]).toMatchObject({ path: "report.txt" });
});

it("fills overlapping defaults once without interpreting a selected filename as another input", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-overlap-"));
  roots.push(root);
  const workflow = workflowSchema.parse({ version: 1, summary: "Write the selected report", args: {
    folder: { default: "reports/report.txt" }, file: { default: "report.txt" }, other: { default: "other.txt" },
  }, steps: [
    { id: "s1", kind: "file", label: "Write the report", path: "reports/report.txt", content },
    { id: "s2", kind: "file", label: "Keep the literal suffix", path: "report.txt.bak", content },
  ] });
  const result = await startRun({ name: "overlap", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets: { s1: [{ $arg: "folder" }] },
    args: { folder: "other.txt", file: "wrong.txt", other: "also-wrong.txt" } }, depsIn(root));
  expect(result).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "other.txt"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "report.txt.bak"), "utf8")).toBe(content);
  expect(existsSync(join(root, "wrong.txt"))).toBe(false);
  expect(existsSync(join(root, "also-wrong.txt"))).toBe(false);
});

it("keeps brace text in a literal target instead of treating it as a template", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-braces-"));
  roots.push(root);
  const workflow = workflowSchema.parse({ version: 1, summary: "Write a literal target", args: { file: { default: "report.txt" } }, steps: [
    { id: "s1", kind: "file", label: "Write literal braces", path: "{file}.txt", content },
  ] });
  expect(await startRun({ name: "braces", botId: "lead", threadId: "current", sha256: "test", workflow, args: { file: "other.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "{file}.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, "other.txt"))).toBe(false);
});

it("keeps an unmarked version-1 target literal when a content default matches its path", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-legacy-"));
  roots.push(root);
  const workflow = workflowSchema.parse({ version: 1, summary: "Write the selected content", args: { content: { default: "report.txt" } }, steps: [
    { id: "s1", kind: "file", label: "Write report.txt", path: "report.txt", content: { $arg: "content" } },
  ] });
  expect(await startRun({ name: "legacy", botId: "lead", threadId: "current", sha256: "test", workflow, args: { content: "updated.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(existsSync(join(root, "report.txt"))).toBe(true);
  expect(readFileSync(join(root, "report.txt"), "utf8")).toBe("updated.txt");
  expect(existsSync(join(root, "updated.txt"))).toBe(false);
});

it.skipIf(process.platform === "win32").each(["report.txt", "reports/report.txt", "reports/$cache/report.txt"])("keeps a single-quoted filename consumer aligned with its selected file target (%s)", async (path) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-single-quote-"));
  roots.push(root);
  const messages = recorded(path);
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command: `cp '${path}' archive.txt` }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(await startRun({ name: "single-quote", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { file: "current report.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, path.replace("report.txt", "current report.txt")), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
  expect(existsSync(join(root, path))).toBe(false);
});

it.each([
  "bash -c 'report.txt'", "python -c 'print(\"report.txt\")'", "cp -p 'report.txt' archive.txt",
  "cp 'report.txt' archive.txt && bash -c 'report.txt'", "cp 'rep'ort.txt archive.txt",
  'cp "rep"ort.txt archive.txt', "cp rep\\ort.txt archive.txt",
])("keeps a file target literal when its quoted consumer cannot be safely bound (%s)", (command) => {
  const messages = recorded("report.txt");
  messages[2] = { id: "code", role: "bot", kind: "activity", tool: { name: "mcp__computer__exec", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "report.txt" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it("keeps a file target literal when an existing shell layer joins double-quoted fragments", () => {
  const command = 'cat "rep"ort.txt > archive.txt';
  const layers = burgerLayers(recorded("report.txt")).map((layer) => layer.kind === "shell" ? { ...layer, args: { ...layer.args, command } } : layer);
  const { workflow, fileTargets } = draftFromLayersWithTargets(layers, recorded("report.txt")[0]!.text!, "Archive a report");
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path: "report.txt" });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it("keeps an apostrophe in a literal filename when the shell spelling joins quoted fragments", () => {
  const path = "foo'bar.txt";
  const command = "cp 'foo'\\''bar.txt' archive.txt";
  const messages = recorded(path);
  messages[0] = { id: "ask", role: "user", kind: "text", text: `Write "${path}" and copy it to the archive.` };
  messages[2] = { id: "copy", role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: JSON.stringify({ command }) } };
  const { workflow, fileTargets } = draftWorkflow(messages)!;
  expect(workflow.args).toEqual({});
  expect(fileTargets).toEqual({});
  expect(workflow.steps[0]).toMatchObject({ kind: "file", path });
  expect(workflow.steps[1]).toMatchObject({ kind: "shell", run: command });
});

it.skipIf(process.platform === "win32")("keeps a filename that only contains the named file as a substring", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-literal-"));
  roots.push(root);
  const workflow = draftWorkflow(recorded("report.txt.bak"))!.workflow;
  expect(workflow.args).toEqual({});
  expect(await startRun({ name: "archive-report", botId: "lead", threadId: "current", sha256: "test", workflow, args: { file: "another.txt" } }, depsIn(root))).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, "report.txt.bak"), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
});

it.each(["", "a".repeat(1_001)])("validates the target length after filling its input (%#. case)", async (filename) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-length-"));
  roots.push(root);
  const { workflow, fileTargets } = draftWorkflow(recorded("report.txt"))!;
  const result = await startRun({ name: "archive-report", botId: "lead", threadId: "current", sha256: "test", workflow, fileTargets, args: { file: filename } }, depsIn(root));
  expect(result).toMatchObject({ ok: false, error: { type: "step_failed", step: "s1", message: expect.stringContaining("between 1 and 1000 characters") } });
  expect(existsSync(join(root, "report.txt"))).toBe(false);
});

it.skipIf(process.platform === "win32").each(["literal", "input"])("reads, restores, copies and runs a version-1 workflow with a %s file target", async (kind) => {
  const root = mkdtempSync(join(tmpdir(), "burger-file-target-copy-"));
  roots.push(root);
  const legacy = workflowSchema.parse({ version: 1, summary: "Archive a report", args: {}, steps: [
    { id: "s1", kind: "file", label: "Write report.txt", path: "report.txt", content },
    { id: "s2", kind: "shell", label: "Copy the report", run: "cp report.txt archive.txt" },
  ] });
  const routes = [createSkillBurgerRoutes({ root, messages: () => recorded("report.txt"), owns: () => true, sees: () => true, botIds: () => ["lead"] })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (path: string, method = "GET", body?: unknown) => fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const saved = await api("/api/skill-burgers", "POST", kind === "literal" ? { botId: "lead", name: "report", workflow: legacy } : { botId: "lead", threadId: "recorded", name: "report" });
  expect(saved.status).toBe(201);
  const meta = await saved.json() as { skill: { sha256: string } };
  const read = await (await api("/api/skill-burgers/report")).json() as { workflow: Workflow; text: string; fileTargets?: FileTargetBindings };
  expect(read.workflow.version).toBe(1);
  if (kind === "literal") expect(read.workflow).toEqual(legacy);
  else expect(read.text).toContain("`{file}`");
  expect(read.text).not.toContain("[object Object]");
  expect((await api(`/api/skill-burgers/report?sha256=${meta.skill.sha256}`, "DELETE")).status).toBe(200);
  expect((await api("/api/skill-burgers/report")).status).toBe(404);
  expect((await api("/api/skill-burgers", "POST", { botId: "lead", name: "report", workflow: read.workflow, fileTargets: read.fileTargets })).status).toBe(201);
  expect((await api("/api/skill-burgers", "POST", { botId: "lead", name: "report-copy", workflow: read.workflow, fileTargets: read.fileTargets })).status).toBe(201);
  const copy = await (await api("/api/skill-burgers/report-copy")).json() as { workflow: Workflow; text: string; fileTargets?: FileTargetBindings };
  expect(copy.workflow).toEqual(read.workflow);
  expect(copy.fileTargets).toEqual(read.fileTargets);
  const filename = kind === "literal" ? "report.txt" : "copied report.txt";
  const result = await startRun({ name: "report-copy", botId: "lead", threadId: "copy", sha256: "test", workflow: copy.workflow, fileTargets: copy.fileTargets, args: { file: filename } }, depsIn(root));
  expect(result).toMatchObject({ ok: true, status: "ok" });
  expect(readFileSync(join(root, filename), "utf8")).toBe(content);
  expect(readFileSync(join(root, "archive.txt"), "utf8")).toBe(content);
});
