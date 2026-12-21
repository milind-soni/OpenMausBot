// Shared library skills sit in the data folder, which the bot box hides: an engine that reads a skill's SKILL.md by path
// gets the folders of the skills its bot may use put back, read-only (SendTurnInput.skillReadRoots).

/** A launch with the turn's skill folders added to its read-only lines. */
export function withSkillReads<T extends { ro?: readonly string[] }>(launch: T, roots: readonly string[] | undefined): T {
  return roots?.length ? { ...launch, ro: [...(launch.ro ?? []), ...roots] } : launch;
}

/** Codex's box options with the turn's skill folders; unchanged when there are none. */
export function withSkillBox(custom: { box?: { allowEnv: string[] } }, roots: readonly string[] | undefined): { box?: { allowEnv: string[]; ro?: readonly string[] } } {
  return roots?.length ? { box: withSkillReads({ allowEnv: custom.box?.allowEnv ?? [] }, roots) } : custom;
}
