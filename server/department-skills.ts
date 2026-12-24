import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { departmentKeys, ensureSectionMemoryKey, readSections, sectionContextKey } from "./section-context.ts";
import { isSkillName } from "../shared/skill-md.ts";

export const DEPARTMENT_SKILLS_FILE = "department-skills.json";

/** Checks every own entry of `value`, an own "__proto__" key included, and copies it into a null-prototype record;
 * null when any entry is invalid, so a damaged file is neither trusted nor rewritten. */
export function parseDepartmentAssignments(value: unknown): Record<string, string[]> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const assignments: Record<string, string[]> = Object.create(null);
  for (const [key, names] of Object.entries(value)) {
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && isSkillName(name))) return null;
    assignments[key] = [...names];
  }
  return assignments;
}

const has = (assignments: Record<string, string[]>, key: string): boolean => Object.hasOwn(assignments, key);

type AssignmentsRead = { assignments: Record<string, string[]> } | { error: string };

function readAssignmentsState(root: string): AssignmentsRead {
  let text: string;
  try {
    text = readFileSync(join(root, DEPARTMENT_SKILLS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { assignments: Object.create(null) };
    return { error: "the department skills file could not be read" };
  }
  try {
    const assignments = parseDepartmentAssignments(JSON.parse(text));
    if (assignments) return { assignments };
  } catch {}
  return { error: "the department skills file is invalid" };
}

const unreadableWarned = new Set<string>();

export interface DepartmentSkills {
  /** The library skills given to this department. A bot outside any department gets none. */
  forSection(section: string | undefined): ReadonlySet<string>;
  /** The departments, by current name, that pass `skill` on to their bots. */
  withSkill(skill: string): string[];
}

const NONE: ReadonlySet<string> = new Set();

/** One read of who gets what. A file that cannot be read grants nothing, so no department gains a skill it was not
 * given; the server logs each breakage once. */
export function readDepartmentSkills(root: string): DepartmentSkills {
  const state = readAssignmentsState(root);
  if (!("error" in state)) unreadableWarned.delete(root);
  else if (!unreadableWarned.has(root)) {
    unreadableWarned.add(root);
    console.warn(`Department skills in ${root} can't be read (${state.error}); no department passes on a library skill until it is fixed.`);
  }
  const assignments: Record<string, string[]> = "error" in state ? Object.create(null) : state.assignments;
  const keys = departmentKeys();
  return {
    forSection: (section) => {
      const key = keys.get(sectionContextKey(section));
      return key && has(assignments, key) ? new Set(assignments[key]) : NONE;
    },
    withSkill: (skill) => [...keys].filter(([, key]) => has(assignments, key) && assignments[key]!.includes(skill)).map(([name]) => name),
  };
}

/** Gives `skill` to exactly these departments. Keys of deleted departments are dropped on the way. */
export function setSkillDepartments(
  skill: string,
  departments: readonly string[],
  root: string,
): { departments: string[] } | { error: string } {
  const state = readAssignmentsState(root);
  if ("error" in state) return state;
  const wanted = new Set(departments.map(sectionContextKey));
  let known: Map<string, string>;
  try {
    const sections = new Set(readSections());
    const unknown = [...wanted].filter((name) => !sections.has(name));
    if (unknown.length) return { error: `no such department: ${unknown.map((name) => name || "(none)").join(", ")}` };
    for (const name of wanted) ensureSectionMemoryKey(name);
    known = departmentKeys(true);
  } catch {
    return { error: "the departments could not be read" };
  }
  const next: Record<string, string[]> = Object.create(null);
  for (const [name, key] of known) {
    const names = new Set((has(state.assignments, key) ? state.assignments[key]! : []).filter((one) => one !== skill));
    if (wanted.has(name)) names.add(skill);
    if (names.size) next[key] = [...names].sort();
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(root, DEPARTMENT_SKILLS_FILE), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return { departments: [...known.keys()].filter((name) => wanted.has(name)) };
}
