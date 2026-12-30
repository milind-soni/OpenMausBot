import { AgentSessionRegistry } from "../registry.ts";
import { AntigravitySessionProvider } from "./antigravity.ts";
import { ClaudeSessionProvider } from "./claude.ts";
import { CodexSessionProvider } from "./codex.ts";
import { DeepSeekSessionProvider } from "./deepseek.ts";
import { GrokSessionProvider } from "./grok.ts";
import { HermesSessionProvider } from "./hermes.ts";
import { MuseSessionProvider } from "./muse.ts";
import { OpenClawSessionProvider } from "./openclaw.ts";
import { OpenCodeSessionProvider } from "./opencode.ts";
import { OpenCode2SessionProvider } from "./opencode2.ts";
import { PiSessionProvider } from "./pi.ts";

export function createDefaultAgentSessionRegistry(): AgentSessionRegistry {
  return new AgentSessionRegistry([
    ClaudeSessionProvider,
    CodexSessionProvider,
    PiSessionProvider,
    AntigravitySessionProvider,
    MuseSessionProvider,
    DeepSeekSessionProvider,
    GrokSessionProvider,
    HermesSessionProvider,
    OpenCodeSessionProvider,
    OpenCode2SessionProvider,
    OpenClawSessionProvider,
  ]);
}
