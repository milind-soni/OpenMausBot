---
name: wrap-api
description: "Turn an HTTP API into tools you can call: a small MCP server in your shared bot folder that you connect with mcp_server, prove with a real call, and back with a short skill. Use when the person asks you to wrap an API, make tools or an MCP server for a service, or use a service's API that no connected app or MCP server already covers."
---

# Wrap an API

You turn an HTTP API into an MCP server that runs on the computer MausBot runs on, connect it with `mcp_server`, prove a
real call works, and write a skill that says when to use it. The person gets tools that last across chats. Keys stay in the
app: never in a file, a command or the chat.

Before you build, check that nothing covers it already: `mcp_server` list, your connected apps, and whether the service
publishes its own MCP server (search for it). Offer that first; it is theirs to maintain. Build only when none fits or
the person still wants this.

## 1. Name the data shape first

Read the API's own documentation (search and open it; never guess an endpoint). Then write down, for yourself:

- The 2 to 6 jobs the person wants. Each job is one tool. Leave out every endpoint nobody asked for.
- For each tool: the method and path, the inputs a person would give (a city, not a station id, when the API can look
  one up), and the few fields of the answer that matter.
- How it signs in: no key, a key in a header (which header, any prefix such as `Bearer `), or a key in the address
  (which parameter). An API that needs a browser sign-in (OAuth) is not for this skill: say so, and offer the service's
  own MCP server or connected app if it has one.

Ask the person only when the jobs are unclear. Otherwise go.

## 2. Build it

`<root>` is the folder named by this skill's `root`; it holds the files below. `sharedBotFolder` is in your file
locations. `node --version` must say 18 or later. If Node is missing or older, tell the person they need it from
nodejs.org and stop.

1. Make `<sharedBotFolder>/apis/<name>/`. `<name>` is short: lowercase letters, digits and hyphens, starting with a
   letter, at most 32 characters. It is also the MCP server's name.
2. Copy `<root>/mcp-stdio.mjs` into it unchanged. It speaks MCP, sends the key, goes through the proxy your commands
   use, keeps the key on the API's own host and out of every answer, and cuts answers over 100,000 characters.
3. Copy `<root>/server.example.mjs` to `server.mjs` there and replace the example with your tools:
   - `name`, `baseUrl` (https), and `auth` when there is a key: `{ env: "ACME_API_KEY", header: "Authorization", prefix:
     "Bearer " }` or `{ env: "ACME_API_KEY", query: "api_key" }`. Name the variable after the service. Never use
     `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`: the app swaps those.
   - Each tool: a `snake_case` name, a description that says when to use it and what comes back (with units), an
     `inputSchema` whose properties each have a description, and `required`.
   - `run(args, api)` calls `api.get(path, query)`, `api.post(path, body, query)` or `api.request(method, path, { query,
     body, headers })` and returns only the fields that matter. A thrown error reaches the model as the tool's answer.
   - Add `annotations: { readOnlyHint: true }` to tools that only read. Leave it off anything that creates, changes,
     sends, pays or deletes.
4. Prove it before you add it. `node "<root>/try.mjs" <folder>/server.mjs` lists the tools. `node "<root>/try.mjs"
   <folder>/server.mjs <tool> '<json args>'` makes a real call. Call every read-only tool once with real inputs and check
   the answer against the documentation. Fix and run again until each answer is right and small. With a key, the call
   answers that the key is not set; that is expected here, and proves the wiring.

## 3. Connect it

`mcp_server` add with `name`, `command` "node" and `args` [the absolute path of `server.mjs`]. Leave `env` out even
when it needs a key; the key comes last (step 5).

- At Full access, add turns it on and tests it. If the test fails, fix `server.mjs`, `mcp_server` restart, then test.
- Below Full access, it is saved switched off and the person gets a card to turn it on. Do steps 4 to 6, then end the
  turn.

`mcp_server` says when its tools reach you. As soon as you have them, call one read-only tool for real.

## 4. Write its skill

`skill_manage` create with a `skill_md` whose frontmatter `name` is `<name>-api`, under 40 lines. Its description names
the service and the jobs, so it comes up when they are asked for. The body holds what the tool descriptions cannot:
which tool to call first, how to get an id another tool needs, limits and units, and what the API cannot do. Name the
folder it lives in.

## 5. The key, last

Skip this without a key. Otherwise this guide may not be with you when the person saves it, so say in your message
what comes next: once it is saved, you add it to the server and try a call. Then `request_credential` with `label`
"<Service> API key", a `reason` that says where to find it, and `delivery` "ref", and end the turn. When you resume,
`mcp_server` update the server with `env` {"ACME_API_KEY": "<the secretRef>"} and call one read-only tool once you
have its tools. A tool that answers "ACME_API_KEY is not set" says the same.

## 6. Tell the person

One short message: the tools you made, one line each; that they run on this computer while MausBot is open; that the
key, if any, stays in the app; and one thing to ask you to try it.

## Later

- Change or add a tool: edit `server.mjs`, run `try.mjs`, then `mcp_server` restart and test. Update its skill to match.
- Remove it when the person asks: `mcp_server` remove (it deletes the saved key too), delete its skill, then ask before
  deleting the folder.
- Never put a key in `server.mjs`, a skill, a note or a command, and never print one.
