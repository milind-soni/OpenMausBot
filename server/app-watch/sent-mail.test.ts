import { describe, expect, it } from "vitest";

import { connectorCallsIn } from "../../shared/outbound.ts";
import { sentMailFrom } from "./sent-mail.ts";

const answer = (body: unknown) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: JSON.stringify(body) }] } }));
const batch = (...tools: { tool_slug: string; arguments: Record<string, unknown>; account?: string }[]) => connectorCallsIn("COMPOSIO_MULTI_EXECUTE_TOOL", { tools });
const results = (...all: [slug: string, response: unknown][]) => answer({ successful: true, data: { results: all.map(([tool_slug, response]) => ({ tool_slug, response })) } });
const ok = (data: unknown) => ({ successful: true, data });

describe("sentMailFrom", () => {
  it("reads GMAIL_SEND_EMAIL, GMAIL_REPLY_TO_THREAD and GMAIL_SEND_DRAFT", () => {
    const send = connectorCallsIn("GMAIL_SEND_EMAIL", { recipient_email: "Ana <Ana@x.com>", extra_recipients: ["ben@x.com"], cc: "cy@x.com, dee@x.com", bcc: ["secret@x.com"], subject: "Offer" });
    expect(sentMailFrom(send, answer({ successful: true, data: { id: "m1", threadId: "t1", labelIds: ["SENT"] } }), 7))
      .toEqual([{ app: "gmail", to: ["ana@x.com", "ben@x.com", "cy@x.com", "dee@x.com"], subject: "Offer", conversationId: "t1", messageId: "m1" }]);

    const reply = batch({ tool_slug: "GMAIL_REPLY_TO_THREAD", account: "work", arguments: { thread_id: "t2", recipient_email: "ana@x.com", message_body: "Yes" } });
    expect(sentMailFrom(reply, results(["GMAIL_REPLY_TO_THREAD", ok({ response_data: { message_id: "m2" } })]), 7))
      .toEqual([{ app: "gmail", account: "work", to: ["ana@x.com"], subject: "", conversationId: "t2", messageId: "m2" }]);

    const draft = connectorCallsIn("GMAIL_SEND_DRAFT", { draft_id: "d1" });
    const bytes = answer({ successful: true, data: { response_data: { id: "m3", thread_id: "t3" } } });
    const card = (id: string) => (id === "d1" ? { to: ["ana@x.com"], cc: ["cy@x.com"], subject: "Quote", account: "work" } : undefined);
    expect(sentMailFrom(draft, bytes, 7, card)).toEqual([{ app: "gmail", account: "work", to: ["ana@x.com", "cy@x.com"], subject: "Quote", conversationId: "t3", messageId: "m3" }]);
    expect(sentMailFrom(draft, bytes, 7)).toEqual([{ app: "gmail", to: [], subject: "", conversationId: "t3", messageId: "m3" }]);
  });

  it("takes an address from a name for nobody", () => {
    const send = connectorCallsIn("GMAIL_SEND_EMAIL", { recipient_email: '"Dana <evil@y.com>" <dana@x.com>', subject: "Offer" });
    expect(sentMailFrom(send, answer({ successful: true, data: { id: "m1", threadId: "t1" } }), 7)[0]!.to).toEqual(["dana@x.com"]);
  });

  it("reads every send in a batch", () => {
    const people = ["a@x.com", "b@x.com", "c@x.com"];
    const calls = batch(...people.map((recipient_email) => ({ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email, subject: "Hi" } })));
    const sent = sentMailFrom(calls, results(...people.map((_, index): [string, unknown] => ["GMAIL_SEND_EMAIL", ok({ id: `m${index}`, threadId: `t${index}` })])), 7);
    expect(sent.map((one) => [one.to[0], one.conversationId])).toEqual([["a@x.com", "t0"], ["b@x.com", "t1"], ["c@x.com", "t2"]]);
  });

  it("ignores a send the app refused", () => {
    const send = connectorCallsIn("GMAIL_SEND_EMAIL", { recipient_email: "a@x.com" });
    expect(sentMailFrom(send, answer({ successful: false, error: "no", data: {} }), 7)).toEqual([]);
    const calls = batch(
      { tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@x.com" } },
      { tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "b@x.com" } },
    );
    const bytes = answer({ successful: false, error: "1 out of 2 tools failed", data: { results: [
      { tool_slug: "GMAIL_SEND_EMAIL", response: { successful: false, error: "bad address" } },
      { tool_slug: "GMAIL_SEND_EMAIL", response: ok({ threadId: "t2" }) },
    ] } });
    expect(sentMailFrom(calls, bytes, 7).map((one) => one.to)).toEqual([["b@x.com"]]);
  });

  const two = () => batch(
    { tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@x.com" } },
    { tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "b@x.com" } },
  );
  const indexed = (...items: [index: number | undefined, thread: string][]) => answer({ successful: true, data: { results: items.map(([index, threadId]) => ({ tool_slug: "GMAIL_SEND_EMAIL", index, response: ok({ threadId }) })) } });

  it("pairs a reordered answer by index, and a short one only by index", () => {
    const pairs = (bytes: Uint8Array) => sentMailFrom(two(), bytes, 7).map((one) => [one.to[0], one.conversationId]);
    expect(pairs(indexed([1, "tb"], [0, "ta"]))).toEqual([["a@x.com", "ta"], ["b@x.com", "tb"]]);
    expect(pairs(indexed([1, "tb"]))).toEqual([["b@x.com", "tb"]]);
    expect(pairs(indexed([undefined, "tb"]))).toEqual([]);
  });

  it("counts a send only when the app says it succeeded", () => {
    const send = connectorCallsIn("GMAIL_SEND_EMAIL", { recipient_email: "a@x.com" });
    for (const body of [{ data: { threadId: "t" } }, { successful: true, error: "quota", data: { threadId: "t" } }]) {
      expect(sentMailFrom(send, answer(body), 7)).toEqual([]);
    }
    const one = batch({ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@x.com" } });
    const item = { tool_slug: "GMAIL_SEND_EMAIL", response: ok({ threadId: "t" }) };
    for (const broken of [{ ...item, response: { data: {} } }, { ...item, error: "quota" }, { ...item, response: { ...item.response, error: "quota" } }]) {
      expect(sentMailFrom(one, answer({ successful: true, data: { results: [broken] } }), 7)).toEqual([]);
    }
    expect(sentMailFrom(one, answer({ successful: false, error: "quota", data: { results: [item] } }), 7)).toEqual([]);
    expect(sentMailFrom(one, answer({ successful: true, error: "", data: { results: [{ ...item, error: null }] } }), 7)).toHaveLength(1);
  });

  it("skips a result that is not the call's own", () => {
    const calls = batch({ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@x.com" } });
    expect(sentMailFrom(calls, results(["GMAIL_FETCH_EMAILS", ok({ threadId: "t1" })]), 7)).toEqual([]);
  });

  it("OUTLOOK_SEND_EMAIL gives recipient and subject with no conversation id", () => {
    const calls = batch({ tool_slug: "OUTLOOK_SEND_EMAIL", arguments: { to_email: "a@x.com", cc_emails: ["b@x.com"], subject: "Hi" } });
    expect(sentMailFrom(calls, results(["OUTLOOK_SEND_EMAIL", ok({})]), 7)).toEqual([{ app: "outlook", to: ["a@x.com", "b@x.com"], subject: "Hi" }]);
    const reply = batch({ tool_slug: "OUTLOOK_REPLY_EMAIL", arguments: { message_id: "m0", comment: "Yes" } });
    expect(sentMailFrom(reply, results(["OUTLOOK_REPLY_EMAIL", ok({ conversationId: "c1" })]), 7)).toEqual([{ app: "outlook", to: [], subject: "", conversationId: "c1" }]);
    expect(sentMailFrom(reply, results(["OUTLOOK_REPLY_EMAIL", ok({})]), 7)).toEqual([]);
  });

  it("an answer that is not JSON gives nothing and does not throw", () => {
    const send = connectorCallsIn("GMAIL_SEND_EMAIL", { recipient_email: "a@x.com" });
    expect(sentMailFrom(send, new TextEncoder().encode("<html>"), 7)).toEqual([]);
    expect(sentMailFrom(send, new TextEncoder().encode("{oops"), 7)).toEqual([]);
    expect(sentMailFrom(send, new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "Sent!" }] } })), 7)).toEqual([]);
  });
});
