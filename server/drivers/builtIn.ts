import type { AnyProviderDriver } from "../contracts.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { GrokDriver } from "./grok.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { GrokBuildDriver } from "./grok-build/driver.ts";
import { GeminiAgentDriver } from "./acp/gemini.ts";
import { KimiAgentDriver } from "./acp/kimi.ts";
import { DroidAgentDriver } from "./acp/droid.ts";
import { OpenCodeDriver } from "./acp/opencode-go.ts";
import { QwenAgentDriver } from "./acp/qwen.ts";
import { CustomAcpDriver } from "./acp/custom.ts";
import { HermesAgentDriver } from "./acp/hermes.ts";
import { DeepSeekAgentDriver } from "./acp/deepseek.ts";
import { ClineAgentDriver } from "./acp/cline.ts";
import { CopilotAgentDriver } from "./copilot/driver.ts";
import { CommandCodeAgentDriver } from "./acp/command-code.ts";
import { MinimaxCodeAgentDriver } from "./acp/minimax-code.ts";
import { QoderAgentDriver } from "./acp/qoder.ts";
import { KiroAgentDriver } from "./acp/kiro.ts";
import { DevinAgentDriver } from "./acp/devin.ts";
import { OmpAgentDriver } from "./acp/omp.ts";
import { PrimeAgentDriver } from "./acp/prime-agent.ts";
import { MistralVibeAgentDriver } from "./acp/mistral-vibe.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { PiDriver } from "./pi.ts";
import { MistralDriver } from "./mistral.ts";
import { CerebrasDriver } from "./cerebras.ts";
import { GroqDriver } from "./groq.ts";
import { GreenferenceDriver } from "./greenference.ts";
import { ModelgoDriver } from "./modelgo.ts";
import { MetaDriver } from "./meta.ts";
import { MuseCodeDriver } from "./muse-code.ts";
import { MinimaxDriver } from "./minimax.ts";

export const BUILT_IN_DRIVERS: readonly AnyProviderDriver[] = [
  GrokDriver,
  GrokBuildDriver,
  GrokAgentDriver,
  GeminiAgentDriver,
  KimiAgentDriver,
  DroidAgentDriver,
  OpenCodeDriver,
  QwenAgentDriver,
  HermesAgentDriver,
  ClineAgentDriver,
  CopilotAgentDriver,
  CommandCodeAgentDriver,
  MinimaxCodeAgentDriver,
  QoderAgentDriver,
  KiroAgentDriver,
  DevinAgentDriver,
  OmpAgentDriver,
  PrimeAgentDriver,
  MistralVibeAgentDriver,
  CustomAcpDriver,
  PiDriver,
  OpenAICompatDriver,
  ClaudeDriver,
  CodexDriver,
  AntigravityDriver,
  MinimaxDriver,
  MistralDriver,
  CerebrasDriver,
  GroqDriver,
  GreenferenceDriver,
  ModelgoDriver,
  MetaDriver,
  MuseCodeDriver,
  DeepSeekAgentDriver,
];
