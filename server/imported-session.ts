/** A session this conversation imported: its first turn resumes that session, and Claude Code forks it so the source is
 * never written. */
export interface ImportedSessionFields {
  importedSession?: string;
  /** Local agent that owned `importedSession`, keeping non-UUID session IDs isolated per agent. */
  importedSessionAgent?: string;
}

/** The first turn of an imported conversation resumes the source as a fork, which leaves the source untouched. */
export const forksImportedSession = (resumeCursor: unknown, task: ImportedSessionFields): boolean =>
  typeof resumeCursor === "string" && task.importedSession === resumeCursor;
