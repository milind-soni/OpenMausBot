// Claude Code 2.1.337 names every SDK session, one-shot calls included, with a side call to the model that OpenMausBot
// never reads; this setting turns that call off.
export function withoutSessionNaming(env: NodeJS.ProcessEnv): void {
  env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = "1";
}
