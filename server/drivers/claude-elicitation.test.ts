import { describe, expect, it } from "vitest";
import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import { claudeElicitations } from "./claude-elicitation.ts";

/** The SDK's side of `onElicitation`, driven by the CLI's own elicitation frames: each request's answer is recorded as the
 * control_response the SDK writes back for it; the SDK sends nothing back for a request the CLI withdrew. */
function harness(isActive?: () => boolean) {
  const written: any[] = [];
  const events: any[] = [];
  const sdk = claudeElicitations((event) => events.push(event), () => true, isActive);
  const cancels = new Map<string, AbortController>();
  const elicit = {
    frame(o: any): boolean {
      if (o?.type === "control_cancel_request") {
        const cancel = cancels.get(o.request_id);
        if (!cancel) return false;
        cancel.abort();
        return true;
      }
      if (o?.type !== "control_request" || o.request?.subtype !== "elicitation") return false;
      const r = o.request;
      const cancel = new AbortController();
      cancels.set(o.request_id, cancel);
      void sdk.ask({ serverName: r.mcp_server_name, message: r.message, mode: r.mode, url: r.url, requestedSchema: r.requested_schema, displayName: r.display_name },
        { signal: cancel.signal, requestId: o.request_id }).then((response) => { if (!cancel.signal.aborted) written.push(sent(o.request_id, response)); });
      return true;
    },
    answer: async (requestId: string, behavior: "allow" | "deny" | "answer", message?: string) => sdk.answer(requestId, behavior, message),
    close: () => sdk.close(),
  };
  return { elicit, written, events };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

const ask = (id: string, request: Record<string, unknown> = {}) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "elicitation", mcp_server_name: "github", message: "Allow access to your repos?", mode: "form", requested_schema: { type: "object", properties: {} }, ...request },
});
const sent = (id: string, response: unknown) => ({ type: "control_response", response: { subtype: "success", request_id: id, response } });
const done = (id: string, behavior: string, source: string) => ({ type: "request.resolved", requestId: `elicitation:${id}`, behavior, source });

describe("claudeElicitations", () => {
  it("turns a plain confirmation into an approval card and accepts it", async () => {
    const { elicit, written, events } = harness();
    expect(elicit.frame(ask("e1"))).toBe(true);
    await flush(); expect(written).toEqual([]);
    expect(events).toEqual([{
      type: "request.opened",
      requestId: "elicitation:e1",
      requestType: "permission",
      tool: "mcp__github",
      summary: "github: Allow access to your repos?",
      requiresExplicitApproval: true,
    }]);
    await expect(elicit.answer("elicitation:e1", "allow")).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("e1", { action: "accept", content: {} })]);
    expect(events.at(-1)).toEqual(done("e1", "allow", "user"));
    await expect(elicit.answer("elicitation:e1", "allow")).resolves.toBe(false);
  });

  it("declines when the person declines", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("e2"));
    await expect(elicit.answer("elicitation:e2", "deny")).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("e2", { action: "decline" })]);
    expect(events.at(-1)).toEqual(done("e2", "deny", "user"));
  });

  it("withdraws the card when the CLI cancels the question", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("e3"));
    expect(elicit.frame({ type: "control_cancel_request", request_id: "e3" })).toBe(true);
    expect(events.at(-1)).toEqual(done("e3", "deny", "timeout"));
    await expect(elicit.answer("elicitation:e3", "allow")).resolves.toBe(false);
    await flush(); expect(written).toEqual([]);
    expect(elicit.frame({ type: "control_cancel_request", request_id: "other" })).toBe(false);
  });

  it("declines a form with fields at once and says why", async () => {
    const { elicit, written, events } = harness();
    expect(elicit.frame(ask("e4", { requested_schema: { type: "object", properties: { token: { type: "string" } } } }))).toBe(true);
    await flush(); expect(written).toEqual([sent("e4", { action: "decline" })]);
    expect(events).toEqual([{ type: "runtime.notice", message: 'github asked you to fill in a field ("Allow access to your repos?"). OpenMausBot can\'t show that form yet, so the request was declined.',
      text: { key: "chat.notice.elicitationFormDeclinedOneMessage", params: { server: "github", message: "Allow access to your repos?" } } }]);
  });

  it("declines a form whose required fields are not listed as properties", async () => {
    const { elicit, written, events } = harness();
    expect(elicit.frame(ask("e4b", { requested_schema: { type: "object", properties: {}, required: ["token"] } }))).toBe(true);
    await flush(); expect(written).toEqual([sent("e4b", { action: "decline" })]);
    expect(events).toEqual([{ type: "runtime.notice", message: 'github asked you to fill in a field ("Allow access to your repos?"). OpenMausBot can\'t show that form yet, so the request was declined.',
      text: { key: "chat.notice.elicitationFormDeclinedOneMessage", params: { server: "github", message: "Allow access to your repos?" } } }]);
  });

  it("declines a link request and passes on only a web link", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("e5", { mode: "url", url: "https://example.com/auth" }));
    elicit.frame(ask("e6", { mode: "url", url: "javascript:alert(1)" }));
    elicit.frame(ask("e6b", { mode: "url", url: "http://example.com/auth" }));
    await flush(); expect(written).toEqual([sent("e5", { action: "decline" }), sent("e6", { action: "decline" }), sent("e6b", { action: "decline" })]);
    expect(events[0].message).toBe("github asked you to open a link to continue: https://example.com/auth. OpenMausBot can't open it from here, so the request was declined. Open the link yourself, then ask the bot to try again.");
    expect(events[0].text).toEqual({ key: "chat.notice.elicitationUrlDeclinedWithUrl", params: { server: "github", url: "https://example.com/auth" } });
    expect(events[1].message).not.toContain("javascript:");
    expect(events[2].message).not.toContain("http://");
    expect(events[1].text).toEqual({ key: "chat.notice.elicitationUrlDeclined", params: { server: "github" } });
    expect(events[2].text).toEqual(events[1].text);
  });

  it.each([
    ["github", "", "chat.notice.elicitationContinue", { server: "github" }, "github asks to continue"],
    ["", "", "chat.notice.elicitationContinueGeneric", undefined, "An MCP server asks to continue"],
    ["", "External words", "chat.notice.elicitationMessageGeneric", { message: "External words" }, "An MCP server: External words"],
  ])("codes the app-owned confirmation words for %s / %s", (server, message, key, params, summary) => {
    const { elicit, events } = harness();
    elicit.frame(ask("confirmation", { mcp_server_name: server, message }));
    expect(events[0]).toMatchObject({ summary, summaryCode: key });
    expect(events[0].summaryParams).toEqual(params);
  });

  it.each([false, true])("keeps the generic server out of raw params in URL notices (%s)", async (withUrl) => {
    const { elicit, events } = harness();
    elicit.frame(ask("url", { mcp_server_name: "", mode: "url", url: withUrl ? "https://example.com" : "http://example.com" }));
    expect(events[0].message).toBe(`An MCP server asked you to open a link to continue${withUrl ? ": https://example.com" : ""}. OpenMausBot can't open it from here, so the request was declined. Open the link yourself, then ask the bot to try again.`);
    expect(events[0].text).toEqual({ key: `chat.notice.elicitationUrlDeclinedGeneric${withUrl ? "WithUrl" : ""}`, params: withUrl ? { url: "https://example.com" } : {} });
  });

  it.each([1, 2])("codes named and generic forms with %i fields and preserves external words", async (fields) => {
    for (const server of ["", "External name"]) {
      for (const message of ["", "External message"]) {
        const { elicit, events } = harness();
        elicit.frame(ask("form", { display_name: server, mcp_server_name: "", message,
          requested_schema: { properties: Object.fromEntries(Array.from({ length: fields }, (_, i) => [`field${i}`, { type: "array", items: { type: "string" } }])) } }));
        expect(events[0].message).toBe(`${server || "An MCP server"} asked you to fill in ${fields === 1 ? "a field" : `${fields} fields`}${message ? ` ("${message}")` : ""}. OpenMausBot can't show that form yet, so the request was declined.`);
        expect(events[0].text).toEqual({ key: `chat.notice.elicitationFormDeclined${server ? "" : "Generic"}${fields === 1 ? "One" : "Many"}${message ? "Message" : ""}`, params: {
          ...(server ? { server } : {}), ...(fields === 1 ? {} : { fields }), ...(message ? { message } : {}),
        } });
      }
    }
  });

  it("asks a flat form as a question card and accepts the values in its schema's types", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f1", { requested_schema: { type: "object", properties: {
      repo: { type: "string", description: "Which repository" },
      count: { type: "integer" },
      ratio: { type: "number" },
      publish: { type: "boolean" },
      level: { type: "string", enum: ["low", "high"] },
      note: { type: "string" },
    }, required: ["repo", "count", "ratio", "publish", "level"] } }));
    await flush(); expect(written).toEqual([]);
    const opened = events[0];
    expect(opened).toMatchObject({ type: "request.opened", requestType: "question", declinable: true, requiresExplicitApproval: true });
    expect(opened.questions.map((question: any) => question.question)).toEqual(["repo: Which repository", "count", "ratio", "publish", "level", "note"]);
    expect(opened.questions[5]).toMatchObject({ optional: true });
    const answers = [["owner/repo"], ["3"], ["0.5"], ["true"], ["high"], []];
    await expect(elicit.answer("elicitation:f1", "answer", formatQuestionAnswers(opened.questions, answers))).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("f1", { action: "accept", content: { repo: "owner/repo", count: 3, ratio: 0.5, publish: true, level: "high" } })]);
    expect(events.at(-1)).toEqual(done("f1", "answer", "user"));
  });

  it("declines a form the person declines", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f2", { requested_schema: { properties: { note: { type: "string" } }, required: ["note"] } }));
    await expect(elicit.answer("elicitation:f2", "deny")).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("f2", { action: "decline" })]);
    expect(events.at(-1)).toEqual(done("f2", "deny", "user"));
  });

  it("declines instead of sending a value that does not fit the field", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f3", { requested_schema: { properties: { count: { type: "integer" } }, required: ["count"] } }));
    await expect(elicit.answer("elicitation:f3", "answer", "three")).resolves.toBe("declined");
    await flush(); expect(written).toEqual([sent("f3", { action: "decline" })]);
    expect(events.at(-1)).toEqual(done("f3", "deny", "user"));
  });

  it("opens a form whose fields are all optional, and sends the ones answered", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f7", { requested_schema: { properties: { note: { type: "string" } } } }));
    await flush(); expect(written).toEqual([]);
    const opened = events[0];
    expect(opened).toMatchObject({ type: "request.opened", requestType: "question" });
    expect(opened.questions).toEqual([{ question: "note", options: [], optional: true }]);
    await expect(elicit.answer("elicitation:f7", "answer", formatQuestionAnswers(opened.questions, [["ship it"]]))).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("f7", { action: "accept", content: { note: "ship it" } })]);
  });

  it("matches an enum answer after trimming and sends the schema's own value", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f8", { requested_schema: { properties: { level: { type: "string", enum: [" low", "high "] } }, required: ["level"] } }));
    const opened = events[0];
    await expect(elicit.answer("elicitation:f8", "answer", formatQuestionAnswers(opened.questions, [["low"]]))).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("f8", { action: "accept", content: { level: " low" } })]);
  });

  it("declines enum choices that trim to the same text, which the card cannot tell apart", async () => {
    const { elicit, written } = harness();
    elicit.frame(ask("f12", { requested_schema: { properties: { level: { type: "string", enum: ["low", " low"] } }, required: ["level"] } }));
    await flush(); expect(written).toEqual([sent("f12", { action: "decline" })]);
  });

  it("counts code points for string length bounds", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f13", { requested_schema: { properties: { mark: { type: "string", maxLength: 1 } }, required: ["mark"] } }));
    const opened = events[0];
    await expect(elicit.answer("elicitation:f13", "answer", formatQuestionAnswers(opened.questions, [["😀"]]))).resolves.toBe("sent");
    await flush(); expect(written).toEqual([sent("f13", { action: "accept", content: { mark: "😀" } })]);
    const short = harness();
    short.elicit.frame(ask("f14", { requested_schema: { properties: { mark: { type: "string", minLength: 2 } }, required: ["mark"] } }));
    const openedShort = short.events[0];
    await expect(short.elicit.answer("elicitation:f14", "answer", formatQuestionAnswers(openedShort.questions, [["😀"]]))).resolves.toBe("declined");
  });

  it("declines a pattern the card could not run in bounded time", async () => {
    for (const pattern of ["^(a+)+$", ".*a.*"]) {
      const { elicit, written } = harness();
      elicit.frame(ask("f15", { requested_schema: { properties: { code: { type: "string", pattern } }, required: ["code"] } }));
      await flush(); expect(written).toEqual([sent("f15", { action: "decline" })]);
    }
  });

  it("declines two fields whose question text cannot be told apart", async () => {
    const { elicit, written } = harness();
    elicit.frame(ask("f9", { requested_schema: { properties: { a: { type: "string", description: "b: c" }, "a: b": { type: "string", description: "c" } } } }));
    await flush(); expect(written).toEqual([sent("f9", { action: "decline" })]);
  });

  it("declines an answered value outside the schema's bounds instead of sending it", async () => {
    const { elicit, written, events } = harness();
    elicit.frame(ask("f10", { requested_schema: { properties: { count: { type: "integer", minimum: 1 }, code: { type: "string", pattern: "^[A-Z]{2}$" } }, required: ["count", "code"] } }));
    const opened = events[0];
    await expect(elicit.answer("elicitation:f10", "answer", formatQuestionAnswers(opened.questions, [["0"], ["ab"]]))).resolves.toBe("declined");
    await flush(); expect(written).toEqual([sent("f10", { action: "decline" })]);
    const ok = harness();
    ok.elicit.frame(ask("f11", { requested_schema: { properties: { count: { type: "integer", minimum: 1 }, code: { type: "string", pattern: "^[A-Z]{2}$" } }, required: ["count", "code"] } }));
    const openedOk = ok.events[0];
    await expect(ok.elicit.answer("elicitation:f11", "answer", formatQuestionAnswers(openedOk.questions, [["2"], ["AB"]]))).resolves.toBe("sent");
    await flush(); expect(ok.written).toEqual([sent("f11", { action: "accept", content: { count: 2, code: "AB" } })]);
  });

  it("treats closing the card as a refusal", async () => {
    const { elicit, written } = harness();
    elicit.frame(ask("f3b", { requested_schema: { properties: { note: { type: "string" } }, required: ["note"] } }));
    await expect(elicit.answer("elicitation:f3b", "answer", QUESTION_DISMISS_MESSAGE)).resolves.toBe("declined");
    await flush(); expect(written).toEqual([sent("f3b", { action: "decline" })]);
  });

  it("keeps declining nested schemas and credential-looking fields", async () => {
    const nested = harness();
    nested.elicit.frame(ask("f4", { requested_schema: { properties: { repo: { type: "object", properties: { name: { type: "string" } } } }, required: ["repo"] } }));
    await flush(); expect(nested.written).toEqual([sent("f4", { action: "decline" })]);
    const secret = harness();
    secret.elicit.frame(ask("f5", { requested_schema: { properties: { access_key: { type: "string" } }, required: ["access_key"] } }));
    await flush(); expect(secret.written).toEqual([sent("f5", { action: "decline" })]);
    const writeOnly = harness();
    writeOnly.elicit.frame(ask("f6", { requested_schema: { properties: { value: { type: "string", writeOnly: true } }, required: ["value"] } }));
    await flush(); expect(writeOnly.written).toEqual([sent("f6", { action: "decline" })]);
  });

  it("withdraws every open card when the session closes", async () => {
    const { elicit, events } = harness();
    elicit.frame(ask("a"));
    elicit.frame(ask("b"));
    elicit.close();
    expect(events.slice(-2)).toEqual([done("a", "deny", "system"), done("b", "deny", "system")]);
    await expect(elicit.answer("elicitation:a", "allow")).resolves.toBe(false);
  });

  it("declines late elicitations and refuses answers once the turn is inactive", async () => {
    let active = true;
    const { elicit, written, events } = harness(() => active);
    elicit.frame(ask("e-open"));
    expect(events).toHaveLength(1);
    active = false;
    await expect(elicit.answer("elicitation:e-open", "allow")).resolves.toBe(false);
    elicit.frame(ask("e-late"));
    await flush();
    expect(written).toEqual([sent("e-late", { action: "decline" })]);
    expect(events).toHaveLength(1);
    elicit.close();
  });

  it("leaves other frames and cards alone", async () => {
    const { elicit } = harness();

    expect(elicit.frame({ type: "assistant" })).toBe(false);
    await expect(elicit.answer("tool-123", "allow")).resolves.toBe(false);
  });
});
