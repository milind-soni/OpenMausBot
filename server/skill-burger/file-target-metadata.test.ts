import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { parseFileTargets, type FileTargetBindings } from "../../shared/skill-burger/file-target.ts";
import { renderWorkflowSkillMd, WORKFLOW_FILE, WORKFLOW_MAX_BYTES, WORKFLOW_TAG, workflowSchema } from "../../shared/skill-burger/format.ts";
import { burgerSource } from "../../shared/skill-burger/saved.ts";
import { parseSkillMd, readSkillFrontmatter, yamlFrontmatterValue } from "../../shared/skill-md.ts";
import { installLibrarySkill, librarySkillDirectory } from "../skill-library.ts";
import { installSkill, setSkillEnabled } from "../skills.ts";
import { applyEditWithTargets, createEditUndo, insertFixWithTargets } from "./edit.ts";
import { findWorkflowSkill, migrateBotBurgers, readWorkflowSkill, renameWorkflowSkill, replaceWorkflowSkill, saveWorkflowSkill } from "./store.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const fixture = () => { const root = mkdtempSync(join(tmpdir(), "burger-target-metadata-")); roots.push(root); return root; };
const workflow = workflowSchema.parse({ version: 1, summary: "Write report", args: { file: { default: "report.txt", label: "file" } }, steps: [
  { id: "s1", kind: "file", label: "Write", path: "report.txt", content: "report" },
  { id: "s2", kind: "file", label: "Receipt", path: "receipt.txt", content: "done" },
] });
const fileTargets: FileTargetBindings = { s1: [{ $arg: "file" }] };
const hash = createHash("sha256").update(JSON.stringify(workflow)).digest("hex");
const marker = { version: 1, workflowSha256: hash, targets: fileTargets };

it.each(["\u2028", "\u2029"])("round-trips a Unicode separator in a file target (case %#)", (separator) => {
  const root = fixture();
  const prefix = "dir" + separator + "/";
  const targets = { s1: [prefix, { $arg: "file" }] };
  const steps = [{ ...workflow.steps[0]!, path: prefix + "report.txt" }];
  const saved = saveWorkflowSkill({ workflow: { ...workflow, steps }, fileTargets: targets, name: "bound", botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
  expect(readWorkflowSkill(saved.name, root)?.fileTargets).toEqual(targets);
});

it("stores explicit bindings separately from strict v1 JSON and keeps legacy defaults literal", () => {
  const root = fixture();
  const bound = saveWorkflowSkill({ workflow, fileTargets, name: "bound", botIds: [], root });
  const legacy = saveWorkflowSkill({ workflow, name: "legacy", botIds: [], root });
  if ("error" in bound || "error" in legacy) throw new Error("save failed");
  const loaded = readWorkflowSkill(bound.name, root)!;
  expect(loaded.fileTargets).toEqual(fileTargets);
  expect(JSON.parse(readSkillFrontmatter(loaded.text)!.fields["file-targets-v1"]!)).toEqual(marker);
  expect(parseSkillMd(loaded.text)).not.toBeNull();
  expect(workflowSchema.parse(JSON.parse(readFileSync(join(librarySkillDirectory(root, bound.name), WORKFLOW_FILE), "utf8")))).toEqual(workflow);
  expect(findWorkflowSkill("lead", legacy.name, root)?.fileTargets).toEqual({});
  expect(readWorkflowSkill(legacy.name, root)!.text).not.toContain("file-targets-v1:");
});

it("distinguishes identical literal workflows with different binding intent when deduplicating", () => {
  const root = fixture();
  const plain = saveWorkflowSkill({ workflow, origin: "lead", botIds: [], root });
  const bound = saveWorkflowSkill({ workflow, fileTargets, origin: "lead", botIds: [], root });
  if ("error" in plain || "error" in bound) throw new Error("save failed");
  expect(bound.name).not.toBe(plain.name);
  expect(saveWorkflowSkill({ workflow, fileTargets, origin: "lead", botIds: [], root })).toEqual(bound);
  expect(saveWorkflowSkill({ workflow, origin: "lead", botIds: [], root })).toEqual(plain);
});

it("preserves repeated spaces and escaped path characters in the metadata scalar", () => {
  const root = fixture();
  const path = 'reports/weekly  "notes"/report.txt';
  const changed = workflowSchema.parse({ ...workflow, steps: [{ ...workflow.steps[0], path }] });
  const bindings: FileTargetBindings = { s1: ['reports/weekly  "notes"/', { $arg: "file" }] };
  const saved = saveWorkflowSkill({ workflow: changed, fileTargets: bindings, botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
  expect(readWorkflowSkill(saved.name, root)).toMatchObject({ workflow: changed, fileTargets: bindings });
});

it.each([
  ["invalid JSON", "{"],
  ["unknown version", JSON.stringify({ ...marker, version: 2 })],
  ["unknown field", JSON.stringify({ ...marker, extra: true })],
  ["wrong workflow hash", JSON.stringify({ ...marker, workflowSha256: "0".repeat(64) })],
  ["missing targets", JSON.stringify({ version: 1, workflowSha256: hash })],
  ["null targets", JSON.stringify({ ...marker, targets: null })],
  ["unknown step", JSON.stringify({ ...marker, targets: { gone: [{ $arg: "file" }] } })],
  ["unknown argument", JSON.stringify({ ...marker, targets: { s1: [{ $arg: "gone" }] } })],
  ["mismatched literal", JSON.stringify({ ...marker, targets: { s2: [{ $arg: "file" }] } })],
  ["non-reference target", JSON.stringify({ ...marker, targets: { s1: ["report.txt"] } })],
])("refuses a saved marker with %s instead of treating it as legacy", (_label, value) => {
  const root = fixture();
  const instructions = renderWorkflowSkillMd("invalid", workflow).replace("tags: workflow", `tags: workflow\nfile-targets-v1: ${yamlFrontmatterValue(value!)}`);
  const installed = installLibrarySkill({ name: "invalid", instructions, source: "skill-burger", tags: [WORKFLOW_TAG], reviewState: "approved", files: [{ path: WORKFLOW_FILE, content: JSON.stringify(workflow) }], root });
  expect(installed).not.toHaveProperty("error");
  expect(readWorkflowSkill("invalid", root)).toBeNull();
  expect(findWorkflowSkill("lead", "invalid", root)).toBeNull();
});

it("refuses duplicate metadata keys even when the last value is valid", () => {
  const root = fixture();
  const value = yamlFrontmatterValue(JSON.stringify(marker));
  const instructions = renderWorkflowSkillMd("duplicate", workflow).replace("tags: workflow", `tags: workflow\nfile-targets-v1: ${value}\nFILE-TARGETS-V1: ${value}`);
  expect(installLibrarySkill({ name: "duplicate", instructions, source: "skill-burger", tags: [WORKFLOW_TAG], files: [{ path: WORKFLOW_FILE, content: JSON.stringify(workflow) }], root })).not.toHaveProperty("error");
  expect(findWorkflowSkill("lead", "duplicate", root)).toBeNull();
});

it.each([" file-targets-v1:", "file-targets-v1 :"])("rejects an unsupported marker spelling %s instead of dropping its binding intent", (key) => {
  const root = fixture();
  const instructions = renderWorkflowSkillMd("malformed", workflow).replace("tags: workflow", `tags: workflow\n${key} ${yamlFrontmatterValue(JSON.stringify(marker))}`);
  expect(installLibrarySkill({ name: "malformed", instructions, source: "skill-burger", tags: [WORKFLOW_TAG], files: [{ path: WORKFLOW_FILE, content: JSON.stringify(workflow) }], root })).not.toHaveProperty("error");
  expect(findWorkflowSkill("lead", "malformed", root)).toBeNull();
});

it("refuses an altered instruction file with the old manifest revision", () => {
  const root = fixture();
  const saved = saveWorkflowSkill({ workflow, fileTargets, name: "bound", botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
  const path = join(librarySkillDirectory(root, saved.name), "SKILL.md");
  const altered = readFileSync(path, "utf8").replace(/^file-targets-v1:.*\n/m, "");
  writeFileSync(path, altered);
  expect(findWorkflowSkill("lead", saved.name, root)).toBeNull();
  expect(readWorkflowSkill(saved.name, root)).toBeNull();
  expect(replaceWorkflowSkill({ name: saved.name, workflow, fileTargets, sha256: saved.sha256, root })).toEqual({ stale: true });
});

it("keeps bindings through rename, edit and undo, and rejects explicit null on save or replace", () => {
  const root = fixture();
  const saved = saveWorkflowSkill({ workflow, fileTargets, name: "bound", botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
  expect(saveWorkflowSkill({ workflow, fileTargets: null, name: "invalid", botIds: [], root })).toHaveProperty("error");
  expect(replaceWorkflowSkill({ name: saved.name, workflow, fileTargets: null, sha256: saved.sha256, root })).toHaveProperty("error");
  const oversized = { ...workflow, steps: [{ ...workflow.steps[0], content: "x".repeat(WORKFLOW_MAX_BYTES) }, workflow.steps[1]] };
  expect(replaceWorkflowSkill({ name: saved.name, workflow: oversized, fileTargets, sha256: saved.sha256, root })).toHaveProperty("error");
  expect(readWorkflowSkill(saved.name, root)).toMatchObject({ workflow, fileTargets });
  const renamed = renameWorkflowSkill({ name: saved.name, to: "renamed", botIds: [], sha256: saved.sha256, root });
  if ("error" in renamed || "stale" in renamed) throw new Error("rename failed");
  const found = readWorkflowSkill(renamed.name, root)!;
  const next = applyEditWithTargets(found.workflow, { action: "set_when", step: "s2", when: { $step: "s1", op: "exists" } }, found.fileTargets);
  if ("error" in next) throw new Error(next.error);
  const edited = replaceWorkflowSkill({ name: renamed.name, ...next, sha256: renamed.sha256, root });
  if ("error" in edited || "stale" in edited) throw new Error("edit failed");
  expect(readWorkflowSkill(renamed.name, root)?.fileTargets).toEqual(fileTargets);
  const id = createEditUndo(root).keep(renamed.name, found.workflow, edited.sha256, found.fileTargets);
  if (!id) throw new Error("undo was not saved");
  const kept = createEditUndo(root).take(id)!;
  expect(kept.fileTargets).toEqual(fileTargets);
  expect(createEditUndo(root).take(id)).toBeNull();
  expect(replaceWorkflowSkill({ name: kept.name, workflow: kept.previous, fileTargets: kept.fileTargets, sha256: kept.sha256, root })).not.toHaveProperty("error");
  expect(readWorkflowSkill(renamed.name, root)).toMatchObject({ workflow, fileTargets });
});

it.each(["fix", "case"] as const)("remaps only the recorded %s file bindings and preserves existing literal steps", (kind) => {
  const added = workflowSchema.parse({ ...workflow, steps: [workflow.steps[0]] });
  const result = kind === "fix"
    ? insertFixWithTargets(workflow, "s2", added.steps, {}, fileTargets)
    : applyEditWithTargets(workflow, { action: "add_case", decide: { after: "s1" }, case: "ready", steps: added.steps }, {}, fileTargets);
  if ("error" in result) throw new Error(result.error);
  const id = kind === "fix" ? "s2_fix1" : "c1";
  expect(result.fileTargets).toEqual({ [id]: [{ $arg: "file" }] });
  expect(parseFileTargets(result.fileTargets, result.workflow)).toEqual(result.fileTargets);
  expect(result.fileTargets).not.toHaveProperty("s1");
  if (kind === "case") {
    const removed = applyEditWithTargets(result.workflow, { action: "remove_case", decide: "d1", case: "ready" }, result.fileTargets);
    expect(removed).toMatchObject({ workflow, fileTargets: {} });
  }
});

it("migrates explicit bot bindings without collapsing them into a legacy library copy", () => {
  const root = fixture();
  const bot = `targets-${Math.random().toString(36).slice(2, 10)}`;
  const plain = saveWorkflowSkill({ workflow, name: "report", origin: bot, botIds: [], root });
  if ("error" in plain) throw new Error(plain.error);
  installSkill(bot, burgerSource(bot), [{ path: "SKILL.md", content: renderWorkflowSkillMd("report", workflow, fileTargets, hash) }, { path: WORKFLOW_FILE, content: JSON.stringify(workflow) }]);
  setSkillEnabled(bot, "report", true);
  expect(migrateBotBurgers([bot], root)).toEqual([{ botId: bot, from: "report", to: "report-2" }]);
  expect(readWorkflowSkill("report", root)?.fileTargets).toEqual({});
  expect(readWorkflowSkill("report-2", root)?.fileTargets).toEqual(fileTargets);
});

it("does not substitute a bot copy for a damaged shared workflow", () => {
  const root = fixture();
  const bot = `targets-${Math.random().toString(36).slice(2, 10)}`;
  installSkill(bot, burgerSource(bot), [{ path: "SKILL.md", content: renderWorkflowSkillMd("report", workflow) }, { path: WORKFLOW_FILE, content: JSON.stringify(workflow) }]);
  setSkillEnabled(bot, "report", true);
  expect(findWorkflowSkill(bot, "report", root)?.workflow).toEqual(workflow);
  const saved = saveWorkflowSkill({ workflow, fileTargets, name: "report", botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
  writeFileSync(join(librarySkillDirectory(root, saved.name), "SKILL.md"), "corrupt");
  expect(findWorkflowSkill(bot, "report", root)).toBeNull();
});
