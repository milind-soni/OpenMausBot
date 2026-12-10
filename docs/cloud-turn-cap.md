# The limit on turns at once on a Cloud

**`on` is per-Cloud only until the wait limit and a reserved bot place land.**
Do not turn it on for the fleet. `report` is safe everywhere: it holds nothing.

A Cloud home held turns back only for memory. A home with memory to spare could
take on so many turns at once that it stopped answering. Each Cloud home now has
a number of turns it runs at once, held through the gate turns already wait at
(`server/engine-memory.ts`). The code is `server/host/cloud-turn-cap.ts`.

It starts in `report`: nothing about when a turn runs changes, and the home
counts what the limit would have held. There is no setting for it in the app.

It is never in force on the desktop app or on a self-hosted server. A
self-hosted server keeps `OMB_TURNS_MAX_RUNNING` (see
[self-hosting.md](self-hosting.md)), which a Cloud home still ignores.

## The number

N is the smaller of:

- what the home's memory, less a tenth, holds at 700 MB a turn, rounded down;
- its CPUs.

It is never under 2. That gives 8 on 8 GB with 8 CPUs, 4 on 4 GB with 4 CPUs
and 2 on 2 GB. A number given by hand (below) replaces it, held to 2 to 64.
On Starter the plan's own limit of 2 still applies; the lower of the two wins.

## The three modes

| Mode | What it does |
|---|---|
| `off` | No limit and nothing counted. |
| `report` | The default. No turn is held. The home counts what `on` would have held (below). |
| `on` | Turns are held to N. |

### What `on` holds

1. Every turn asks for a place, also one whose engine is still running from the
   turn before, and also a burst's.
2. Work that is not a person's own (a routine, a webhook, a bot handing work to
   a bot, a burst) holds at most N-1 places. With N = 2 that is one.
3. A person's own turn goes ahead of all such work that is waiting, however
   long that work has waited. Without this limit, a bot's turn that has waited
   five minutes takes its place by arrival; under it, it does not.
4. A person's own turn is never refused and never dropped for waiting.
5. A turn waiting on work it handed out holds no place, so the work it waits on
   can run.
6. Memory is still checked after a turn has its place.

A waiting turn shows the line a self-hosted server already uses: "Waiting for a
turn: this server runs N tasks at once. Ahead of this one: M. It starts by
itself when one finishes." A wait for memory keeps its own line. No new text
was added.

### Known limits of `on`

- A turn that has its place and then waits for memory is first in line. Turns
  behind it wait too, also ones that need no new engine. This is how the gate
  already works on Starter.
- A turn that handed work out counts for no place from the moment it hands
  out, but it keeps running until it ends, however long that is. Until then
  more than N turns run.
- **Bot work does not age.** Work that is not a person's own can wait without
  end behind a steady stream of people's turns. Nothing moves it up and nothing
  drops it.
- **At N = 2 one stuck bot turn holds the only bot place.** A bot turn that is
  parked, for example on an approval nobody answers, keeps every routine,
  webhook and hand-off on that Cloud waiting until it ends.
- **A burst is cut to N-1 at once.** On 8 GB with 8 CPUs that is 7 where the
  plan allows 25.
- **Starter and Personal are stricter than today.** On a small Cloud N is low
  (2 on 2 GB): bot work gets one place, bursts count, and a running engine no
  longer lets a turn in.
- The line has no length limit and work in it is never dropped. A later change
  adds both for work that is not a person's own.
- Waits for a place are counted with the waits for memory in the health
  report's `room`.
- A turn held only by rule 2 reads "this server runs N tasks at once": the
  whole number, not the N-1 its kind may hold.
- On Starter, a burst's turns now count against the plan's 2, and work that is
  not a person's own gets one of the two.
- Engine kinds the memory gate does not wrap are neither counted nor held.

## What a home reports

The signed health report carries one more key, `turnCap`, beside `room`. It is
`null` where there is no such limit. It holds numbers only:

```json
{
  "mode": 1, "max": 8, "source": 0, "running": 3,
  "hour": { "at": 1800000000000, "peak": 11, "turns": 42, "personWaits": 1, "personWaitMs": 4000, "botWaits": 6, "botWaitMs": 90000, "botHeld": 2 },
  "last": null,
  "boot": { "turns": 420, "personWaits": 3, "personWaitMs": 9000, "botWaits": 31, "botWaitMs": 600000, "botHeld": 12 }
}
```

| Field | Meaning |
|---|---|
| `mode` | 0 `off`, 1 `report`, 2 `on`. |
| `max` | N in force. |
| `source` | Where the mode came from: 0 the default, 1 the environment, 2 the Admin. |
| `running` | Turns running now. A turn waiting on work it handed out is not counted. |
| `hour` | The clock hour so far; `at` is its start. |
| `last` | The clock hour before, or `null` if the home did not run through it. |
| `boot` | The same counts since the server started. They never fall, so the difference between two reads is what happened between them. |
| `peak` | The most turns at once in the hour. Bursts and turns on a running engine are counted. |
| `turns` | Turns started. |
| `personWaits`, `botWaits` | Turns that started when all N places were taken: a person's own, and the rest. |
| `botHeld` | Turns that started with a place free that only a person's turn may take. These are not in `botWaits`. |
| `personWaitMs`, `botWaitMs` | How long those turns would have waited in all. `botWaitMs` covers `botWaits` and `botHeld`. |

The waits are an estimate. The home keeps a line that exists only in its
counts: a turn that would have waited gets a place when a turn that has one
ends, a person's own first. A held turn would also have ended later than it
did, which the estimate does not follow. A wait is added to the hour in which
it would have ended.

In `on` the same numbers are kept, but few turns start without a place, so read
`room` for the waits that happened.

The home also logs one line in an hour whose peak passes N:
`turn cap: 11 turns at once this hour, more than the 8 this Cloud's limit is for`.
It logs the mode at start and at every change.

## How a home is told

There are two ways. The Admin's word wins over the environment's, with one
exception: `OMB_CLOUD_TURN_CAP=off` wins over everything. It is the switch on
the machine itself, for when no Admin can be reached.

### 1. The environment

`OMB_CLOUD_TURN_CAP` is one of `off`, `report`, `on`, `report:<N>`, `on:<N>`.
Unset, or anything else, is the default (`report`, N sized as above). It is
read once at start. It is in the names a Cloud home's server may be given
(`server/cloud-home-start.ts`) and is not passed to a bot's box.

### 2. The Admin's signed plan message

`POST /api/cloud/plan` (signed as today, see [cloud-pro.md](cloud-pro.md)) may
carry one more optional part:

```json
{ "v": 1, "tier": "pro", "limits": { "turnCap": { "mode": "on", "max": 6 } } }
```

`turnCap.mode` is `"off"`, `"report"` or `"on"`. `turnCap.max` is optional: a
whole number, held to 2 to 64. Without it the home sizes N itself.

The rules:

1. **No `limits` key: nothing changes.** A message about the tier or a
   cancellation does not reset the limits.
2. **`limits` is the Admin's whole word on limits.** `"limits": {}` or
   `"turnCap": null` takes the Admin's word back: the home returns to the
   environment's word, or the default.
3. **Unknown fields are ignored**, in `limits` and in `turnCap`.
4. **A `turnCap` the home cannot read changes nothing and is not refused.**
   That is a mode it does not know, or a `max` that is not a whole number of 1
   or more. The answer says so (`taken: false`).
5. **`limits` may come alone**: `{"v":1,"limits":{…}}` is a whole message.
6. It is in force at once, with no restart. Turns waiting for a place look
   again at once.
7. It is kept in `cloud-limits.json` in the data folder, so a restart keeps it.
   If it cannot be saved it is still in force, and the answer carries
   `"kept": false`: the next restart loses it.
8. While the home's environment says `off`, the word is saved but not in
   force. The answer shows `"mode": "off", "source": "env"`.

The answer, when the message carried `limits` as an object:

```json
{ "ok": true, "limits": { "turnCap": { "mode": "on", "max": 6, "source": "admin", "taken": true } } }
```

It is what is in force after the message. `source` is `"admin"`, `"env"` or
`"default"`. `taken` is `false` when the `turnCap` could not be read. `kept` is
there only when it is `false`.

If taking the limits fails outright, the tier and the cancellation in the same
message still count, and the answer is `{"ok":true}` with no `limits`.

**A home from before this change** ignores `limits` when it comes with a tier
or a cancellation, and answers `{"ok":true}` with no `limits` in it. It refuses
a message that carries only `limits` with `400 {"error":"invalid_plan"}`. So
the Admin should send `limits` together with the tier, and read a `200` with no
`limits` in the answer as "this home does not keep limits yet". After a home is
updated the Admin must send the limits again; it already sends the plan again
when a home's image changes.

A `limits` that is not an object (a string, a number, a list) is passed over
the same way: the rest of the message counts and the answer has no `limits`.

## Turning one Cloud on

- From the Admin, once it sends limits: `"limits": {"turnCap": {"mode": "on"}}`
  for that Cloud. To go back: `{"mode": "report"}`, or `{"mode": "off"}`.
- Without the Admin: set `OMB_CLOUD_TURN_CAP=on` (or `on:<N>`) in that home's
  environment and restart it.

Read a week of `turnCap` numbers in `report` first, and check N against them.

## Turning it off on the machine

When the Admin said `on` and cannot be reached, there are two ways back, both
on the home itself:

1. Set `OMB_CLOUD_TURN_CAP=off` and restart. This wins over the saved word.
2. Delete `cloud-limits.json` from the data folder and restart. The home is
   back on the environment's word, or the default (`report`).

`cloud-limits.json` is left out of workspace backups, so moving a workspace to
another Cloud does not carry the limit along. A copy of the whole data folder
(a volume snapshot, for example) does carry it: a home restored from one runs
under the word the Admin had given when the copy was made, until the Admin
sends the plan again.

## In the turn timings

A turn held for a place under this limit is recorded as `cloud-limit`. The
plan's own limit stays `plan-limit`, and a wait for memory stays `memory`.
`cloud-limit` appears only while the mode is `on`.
