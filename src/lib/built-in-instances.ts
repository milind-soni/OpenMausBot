/** The server's default instances by id, with their driver kinds, plus `gemini`, which an enterprise licence restores. */
export const BUILT_IN_INSTANCE_DRIVERS: Readonly<Record<string, string>> = {
  grokBuild: "grokBuild", grok: "grokAgent", kimi: "kimiAgent", droid: "droidAgent", githubCopilot: "copilotAgent", commandCode: "commandCodeAgent", minimaxCode: "minimaxCodeAgent", qoderCli: "qoderAgent", kiro: "kiroAgent", devin: "devinAgent", claude: "claudeAgent", codex: "codex",
  chatgpt: "codex", antigravity: "antigravityAgent", opencodeGo: "opencodeGo", openaiCompat: "openai-compat",
  mistral: "mistral", minimax: "minimax", cerebras: "cerebras", groq: "groq", greenference: "greenference", modelgo: "modelgo", meta: "meta", museCode: "museCode", deepseek: "deepseekAgent", openai: "openai-compat",
  claudeApi: "claudeAgent", xaiApi: "grok", openrouter: "openai-compat", qwen: "qwenAgent", hermes: "hermesAgent",
  cline: "clineAgent", pi: "piAgent", omp: "ompAgent", mistralVibe: "mistralVibeAgent", agentZeroLite: "a0liteAgent", gemini: "geminiAgent",
};
