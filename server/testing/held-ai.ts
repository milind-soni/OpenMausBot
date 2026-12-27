// An AI for end-to-end tests that a server reaches over HTTP, like one from an OpenAI-compatible provider. Every answer
// counts 100 tokens in and 10 out.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** It holds every answer until `answer`, and remembers who asked: a message begins with "I am user …". A request of the server's
 * own, such as for a new bot's first suggestions, is kept in full instead. */
export async function heldAi() {
  const asked: string[] = [];
  const held: { user: string; answer(): void; fail(): void }[] = [];
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!raw) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "stand-in" }] }));
    const user = /I am user (\w+)/.exec(JSON.parse(raw).messages.at(-1).content)?.[1] ?? raw;
    asked.push(user);
    const request = {
      user,
      answer() {
        const chunk = (choice: object, usage?: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "stand-in", choices: [{ index: 0, ...choice }], usage })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(chunk({ delta: { role: "assistant", content: "Hello" }, finish_reason: null }) +
          chunk({ delta: {}, finish_reason: "stop" }, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }) + "data: [DONE]\n\n");
      },
      /** As a provider does that doesn't take the key. */
      fail() { res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Incorrect API key provided" } })); },
    };
    held.push(request);
    res.once("close", () => { if (held.includes(request)) held.splice(held.indexOf(request), 1); });
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const users = () => held.map(({ user }) => user);
  /** Takes the held request for one user's message. */
  const call = (user: string) => {
    if (!users().includes(user)) throw new Error(`No request of ${user} is held, only of: ${users().join(", ")}`);
    return held.splice(users().indexOf(user), 1)[0]!;
  };
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`, asked, users, call,
    waiting: () => held.length,
    /** Answers this user, or the one who has waited longest. */
    answer: (user?: string) => (user === undefined ? held.shift() : call(user))?.answer(),
    async close() {
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
    },
  };
}
