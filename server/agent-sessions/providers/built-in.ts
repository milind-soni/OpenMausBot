import { AgentSessionRegistry } from "../registry.ts";
import { ClaudeSessionProvider } from "./claude.ts";
import { CodexSessionProvider } from "./codex.ts";
import { PiSessionProvider } from "./pi.ts";

export function createDefaultAgentSessionRegistry(): AgentSessionRegistry {
  return new AgentSessionRegistry([
    ClaudeSessionProvider,
    CodexSessionProvider,
    PiSessionProvider,
  ]);
}
