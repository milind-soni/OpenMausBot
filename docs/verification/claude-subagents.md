# Claude subagent transcript isolation

Claude Code includes a `parent_tool_use_id` on a subagent's transcript frames.
Its completed assistant messages, replayed inputs, session metadata and results
must not update the parent chat, authentication state, usage or turn completion.
The raw frames remain in native diagnostics. Tool heartbeats still pass through
because a running tool also carries `parent_tool_use_id`.

Run the driver regression and the isolated server workflow:

```sh
pnpm exec vitest run server/drivers/claude-subagent.test.ts server/claude-subagent-chat.e2e.test.ts --maxWorkers=1 --no-file-parallelism
```

The driver uses the official Claude Agent SDK against the repository's fake CLI.
It replays five long helper reports, a report arriving after the parent result,
and child metadata, errors, tool calls and usage. The parent must publish only
`hello from fake claude`, finish successfully once at its own cost, and keep its
own native session ID. The tool heartbeat remains visible as activity.

The end-to-end test launches the standard verification server in a disposable
home and data directory. It creates one fixture bot, sends and waits through
`runControlOmb` with that fixture's explicit URL, then reads the same message API
as the frontend. After the initial greeting, there must be exactly one bot reply
and no internal report marker. Both early and late reports must still be present
in the native log. The fixture closes and removes its data in `finally`.

This proves SDK event projection and persisted chat delivery with synthetic
native messages. It does not invoke an authenticated model, modify existing
history, or exercise a packaged desktop renderer.
