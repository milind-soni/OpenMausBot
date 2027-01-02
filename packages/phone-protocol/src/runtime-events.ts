/** Canonical runtime-event shapes, as they ride the live wire and the
 * inspector log. */
import type { AskQuestion } from "./ask-question.ts";
import type { ServerText, ServerTextParams } from "./server-text.ts";
import type { LiveStep, TurnProgressFields } from "./turn-progress.ts";
import type { SubagentEntry, SubagentUsage } from "./subagents.ts";
import type { WireToolDiff } from "./wire-tool.ts";
export type { SubagentRecord } from "./subagents.ts";

export type DriverKind = string;
export type InstanceId = string;
export type ThreadId = string;
export type TurnId = string;

export interface ModelVariantOption {
  id: string;
  label: string;
}

export interface ModelVariantState {
  options: ModelVariantOption[];
  currentValue?: string;
}

/** A slash command an active session advertises for the current conversation. */
export interface SessionSlashCommand {
  name: string;
  description: string;
  input?: { hint: string };
}

// A subset of upstream's ProviderRuntimeEvent union, sharing one base. `raw`
// carries the native protocol message behind the normalization.
export interface RuntimeEventBase {
  eventId: string;
  provider: DriverKind;
  providerInstanceId?: InstanceId;
  threadId: ThreadId;
  createdAt: string;
  turnId?: TurnId;
  itemId?: string;
  requestId?: string;
  raw?: { source: string; payload: unknown };
  /** Text the provider's own client produced instead of the model (an API
   * error it reports as a reply). Rendered like any other item, but not a
   * sign that the model received or acted on the prompt. */
  synthetic?: boolean;
}

export type RuntimeEvent = RuntimeEventBase &
  (
    | {
        type: "session.started"; sessionId: string | null; model?: string | null;
        /** Selected catalog ID after any account fallback, including tier qualifiers. */
        selectedModel?: string;
        /** the provider refused the turn's resumeCursor and this new session
         * was started from the turn's recoveryText */
        rebuilt?: boolean;
        /** the turn's `custom` MCP servers the engine reported could not connect */
        mcpFailed?: string[];
        /** A process started for this turn: from its start to this event, and to each tool server's tool list. */
        startup?: { initMs: number; mcp?: Array<{ server: string; ms: number }> };
      }
    | { type: "session.model-variants"; model: string; variants: ModelVariantState }
    | { type: "session.commands"; commands: SessionSlashCommand[] }
    | { type: "session.exited"; reason?: string }
    | {
        type: "turn.started";
        /** How its engine process came to be: started for it, kept from the last turn, or started before the message. */
        engineStart?: "cold" | "warm" | "prestarted";
      }
    | {
        type: "turn.retrying";
        /** 1-based: the retry about to be launched (1 = first relaunch). */
        attempt: number;
        delayMs: number;
        /** Why this failure was judged retry-worthy. */
        reason: string;
      }
    | {
        type: "turn.completed";
        /** The model used for the final request after an in-session escalation. */
        escalatedModel?: string;
        ok: boolean;
        stopReason?: string | null;
        /** With stopReason "auth_required": the driver proves the prompt never reached the model, so sending it
         * again repeats nothing. */
        unsent?: true;
        /** With ok: false: a resumed session id the provider refused to continue, cleared before the next turn. */
        invalidatedSessionId?: string;
        cost?: number | null;
        denials?: string[];
        /** the turn's `custom` MCP servers the engine could not start, from an engine that learns it after `session.started` */
        mcpFailed?: string[];
        /** THIS turn's token total, as the provider reports it at the end: the
         * one figure the harness accumulates. thread.token-usage.updated means
         * something different per driver and must never be summed. */
        usage?: { input: number; output: number; cachedInput?: number };
        /** The models this turn ran, each with its share of the turn's tokens and cost, when the
         * engine reports a per-model breakdown that adds up to `usage` and `cost` (Claude's native
         * subagents). Absent: the turn is one row under the turn's own model. */
        modelUsage?: Record<string, { input: number; output: number; cachedInput: number; costUsd: number | null }>;
      }
    | {
        /** A resumable terminal: the turn exhausted its model/tool budget and
         * a structured handoff was persisted. */
        type: "cap.exhausted";
        /** Absolute path to the persisted handoff for the dead turn. */
        handoffPath: string;
        /** What stopped the turn without a final answer. */
        reason: "cap";
      }
    | {
        type: "turn.wait_started";
        /** The computer or browser this turn queued behind (e.g. "computer:box:bx_…", "browser:bot-…"). */
        resource: string;
        /** Where this turn sat in the resource's arrival-ordered waitlist when
         * the wait began. */
        position?: number;
        /** Who held the computer when the wait began, if the holder was known. */
        holder?: { name: string; task?: string };
      }
    | {
        type: "turn.wait_ended";
        resource: string;
        holder?: { name: string; task?: string };
        /** How long the turn actually waited. */
        waitedMs: number;
        /** acquired: the claim landed; stopped: the turn was stopped or
         * cancelled while waiting; parked: the wait ceiling settled the turn
         * for resume; gave_up: only in older recorded logs. */
        outcome: "acquired" | "gave_up" | "parked" | "stopped";
      }
    | {
        type: "item.started";
        itemType: "tool" | "reasoning";
        title?: string;
        /** The shell command the call runs, on one redacted line of at most
         * 200 characters, for the chip and the Verify card. Absent for calls
         * that run no command (a Read, a fetch). */
        summary?: string;
        /** Human-readable display summary supplied by the harness (e.g. `toolSummary`),
         * on one redacted line of at most 200 characters. Distinct from command-only `summary`. */
        displaySummary?: string;
        /** Bounded, redacted display preview; never raw tool arguments. */
        input?: string;
        /** What the call works on, read from `summary` and `input` as the event passes the bus. */
        step?: LiveStep;
        /** Bounded pre-edit unified diff captured for file-editing tool calls. */
        diff?: WireToolDiff;
      }
    | {
        type: "item.updated";
        itemType: "tool" | "reasoning";
        tokens?: number | null;
        title?: string;
        /** The shell command the call runs, on one redacted line of at most
         * 200 characters, when a tool call update refines the call. */
        summary?: string;
        /** Human-readable display summary supplied by the harness, on one redacted
         * line of at most 200 characters, when a tool call update refines the call. */
        displaySummary?: string;
        /** Bounded, redacted display preview; never raw tool arguments. */
        input?: string;
        /** What the call works on, read from `summary` and `input` as the event passes the bus. */
        step?: LiveStep;
        /** Bounded pre-edit unified diff captured for file-editing tool calls. */
        diff?: WireToolDiff;
      }
    /** Output a running call printed, as its engine streams it: a chunk to append, or with `whole` all of it so far.
     * Live only: the bus folds it into the status line's `tail` and never logs or forwards it. */
    | { type: "item.output"; itemType: "tool"; text: string; whole?: boolean }
    /** What the engine is doing right now (a tool call being written or run), for the chat's status line. Live only:
     * the bus coalesces it and never writes it to the event log; nothing stores it. */
    | Omit<TurnProgressFields, "itemId">
    | { type: "item.completed"; itemType: "tool"; ok: boolean; output?: string; resultReceipt?: import("./wire-tool.ts").ToolResultReceipt }
    | { type: "item.completed"; itemType: "assistant_text"; text: string }
    /** Provider-generated raster bytes, folded into the private attachment
     * store and never forwarded to renderer SSE. `fromTool`: a tool's result
     * returned the image to the engine; the bot did not make or send it. */
    | { type: "item.completed"; itemType: "assistant_image"; data: string; alt?: string; fromTool?: true }
    | { type: "content.delta"; streamKind: "assistant_text" | "reasoning_text"; delta: string; /** A room reply as it goes out: the member speaking. */ botId?: string }
    | {
        type: "subagent.started";
        agentId: string;
        parentItemId: string;
        description: string;
        subagentType?: string;
        model?: string;
        prompt?: string;
      }
    | {
        type: "subagent.updated";
        agentId: string;
        model?: string;
        entries?: SubagentEntry[];
        usage?: SubagentUsage;
        /** Text the child has streamed since its last complete assistant frame; replaced by that frame's entries. */
        liveText?: string;
      }
    | { type: "subagent.completed"; agentId: string; status: "done" | "failed"; output?: string }
    | {
        type: "request.opened";
        requestType: "permission" | "question";
        /** The engine keeps working while this is open, so the turn does not wait on the person. */
        blocking?: false;
        tool: string;
        summary: string;
        /** Fixed `chat.notice.*` summary words beside their English fallback; absent for provider-authored text. */
        summaryCode?: string;
        summaryParams?: ServerTextParams;
        /** Complete native shell input and its effective working directory.
         * Used for exact-command grants; never reconstructed from a display
         * summary, tool title, or argv. Absent when either value is unknown. */
        command?: { command: string; cwd: string };
        /** The shell command line exactly as the engine sent it, even when `command` is absent for want of a cwd.
         * Used by the safety floor and repeat counter. Never broadcast or used to grant permission. */
        commandLine?: string;
        /** The files a read tool's ask reads (absolute): a request that reads only the bot's own files is answered
         * without the person. Like `command`, never broadcast. */
        reads?: string[];
        /** The configured MCP server and the tool this asks about, when the driver knows both apart from the display
         * text. `tool` may then be the bare tool name. */
        mcpTool?: { server: string; tool: string };
        choices?: string[];
        /** A provider's structured ask (Claude's AskUserQuestion): the whole
         * set of questions, each with its own options, so the card can offer
         * them instead of an Allow/Deny a person cannot answer. */
        questions?: AskQuestion[];
        /** The person may decline this question and the asker hears it was refused (an MCP elicitation form, whose
         * tool call ends on decline instead of waiting out its timeout). */
        declinable?: boolean;
        /** "tool" (or absent): a harness tool call; "output": a block parsed
         * from model-authored final output. Untrusted-input rules apply either
         * way. */
        origin?: "tool" | "output";
        approvalScope?: "local-computer";
        /** Provider asks to widen its configured sandbox. Only explicit Full
         * access may answer this automatically; Auto/remembered grants may not. */
        requiresExplicitApproval?: boolean;
        /** Whether the provider's own automatic reviewer was running when it
         * raised this request. Claude reports its effective permission mode in
         * its init frame and silently starts in Manual when Auto is unavailable
         * for the model. "inactive": the app's own safe-Auto rules may answer;
         * unset: nobody knows. */
        nativeReview?: "active" | "inactive";
        /** The provider can keep an allow for the rest of its session
         * ("Always allow this session"): Claude through its own suggested
         * permission rules, ACP agents through `allow_always` or the
         * driver's per-session memory. Unset when answers are one-shot. */
        allowSession?: boolean;
      }
    | {
        type: "request.resolved";
        behavior: "allow" | "deny" | "answer";
        /** As on the request it settles. */
        blocking?: false;
        /** who decided: a person, auto mode, the ask's own timeout, the
         * harness (turn ended / settings changed), or nobody — the answerer
         * was already gone and the action never ran */
        source: "user" | "auto" | "timeout" | "system" | "unavailable" | "peer";
        approvalScope?: "local-computer";
        /** Optional reason attached to the approval card while waiting, preserved on timeout. */
        heldReason?: string;
      }
    | {
        type: "thread.token-usage.updated"; input: number; output: number; cachedInput?: number;
        /** What the model's window held on the most recent model call — the
         * whole prompt, cache reads included — and the window's size when the
         * driver knows it. The figure that predicts the next message's cost. */
        contextTokens?: number; contextWindow?: number;
        /** The part of `output` spent reasoning, where the engine reports it. A per-call report carries the call's own
         * message id in `itemId`, repeated on every frame of that call. */
        reasoning?: number;
      }
    // `setup`: fixed by installing or configuring something, not by retrying.
    // `accountRefused` (with `setup`): the AI is signed in, and refused the account: its plan, its credits or a policy.
    // `terminal`: the complete turn failed, not a transient error.
    // `claudeUpdate`: this Claude Code is too old for the model.
    // `trialCredit`: the Cloud's Claude credit, a trial's or a plan's, refused the call.
    // `stalled`: the engine went silent and the turn was stopped as stuck.
    // `limitResetsAt`: epoch ms when the usage limit refusing this account resets, when the engine says.
    // `limit`: a usage limit refused this turn: the account's on this engine ("engine"), one model's own window
    // ("model"), or that model's extra usage credits ("credits"); the engine's other models still work for the last two.
    // `limitModels`: the models a "model" limit holds, when one allowance is shared (OpenCode's free models).
    // `partial`: the turn stopped on a step it ran that failed or was not allowed.
    // `refusedAfterReply` (with `partial`): every failed call was refused by the turn's own gate (the safety floor, or
    // the person's no on a card) and the reply was sent beside it, so none ran; such a run completes, partly done,
    // and keeps the failed step in its error line.
    | { type: "runtime.error"; message: string; partial?: boolean; refusedAfterReply?: boolean; setup?: boolean; accountRefused?: true; terminal?: boolean; claudeUpdate?: boolean; trialCredit?: "used_up" | "ended" | "paused" | "too_low";
        stalled?: boolean; limitResetsAt?: number; limit?: "engine" | "model" | "credits"; limitModels?: string[];
        /** the model never received this turn's prompt */
        unsent?: true;
        /** `message` as a `chat.notice.*` key and params, when it is one of the server's fixed sentences. */
        text?: ServerText;
        /** What notifications and a Cloud's rows say in place of `message`, when that is the vendor's own words: they
         * can name the account. */
        shared?: { message: string; text: ServerText } }
    /** Something the person should know that did not fail the turn — for
     * example, a saved model the engine no longer offers was replaced. */
    | { type: "runtime.notice"; message: string; text?: ServerText }
    /** The engine condensed the conversation into its own summary (Claude Code's compact_boundary); the chat marks it. */
    | { type: "context.compacted" }
    /** The app is summarizing earlier messages (true), or has finished or stopped (false). */
    | { type: "context.summarizing"; active: boolean }
  );

export type RuntimeEventListener = (event: RuntimeEvent) => void;
