/** Skills the model may pick on its own (excludes `disable-model-invocation: true`). */
export function modelInvocableSkills<T extends { disableModelInvocation?: true }>(skills: readonly T[]): T[] {
  return skills.filter((skill) => !skill.disableModelInvocation);
}
