# Queued Python automations

Send UTF-8 JSON from Power Automate to an authenticated, sequential worker. The
server stores the original bytes before returning a receipt. Only the worker
pulls the body. This path creates no AI turn, transcript or scheduled run.
Existing bot webhooks are independent.

## Setup

1. Choose one queue for everything that must run serially. Use separate queues
   for separate trust boundaries. Sign in as a workspace administrator. Send
   `POST /api/automation-queues` with `{"name":"Purchasing pilot"}` to the
   **app** using its normal authenticated session and JSON content type.
   A 201 response contains `id`, `url`, `producer` and `worker`. Store the last
   two in separate secrets. They are shown once. Never send the admin session
   to a flow, script or public webhook URL.
2. In the existing shared-mailbox flow, send an HTTP POST to the returned
   **webhook** URL. Verify the advertised host and use HTTPS for remote calls.
   A loopback URL is usable only from that computer. Configure the server's
   public webhook URL and proxy before connecting a remote flow. Keep secrets
   and bodies out of flow run history and proxy logs.
3. Set `Content-Type: application/json`, `Authorization: Bearer <producer>`
   and `Idempotency-Key: <stable-request-and-revision-id>`. The key must contain
   1–200 visible ASCII characters without spaces. Include the platform instance
   in the identity. Use an opaque key. Reuse the same key **and bytes** on all
   retries. Send the JSON directly, without building a prompt. Keep the returned
   job ID alongside the original request for reconciliation.
4. On a worker machine under your control, review a single trusted Python file
   and pin its SHA-256. The runner uses Python 3.9+ and the standard library.
   Create a private working directory and an owner-only JSON configuration
   file (0600 on POSIX). Keep the configuration outside the working directory.

```json
{
  "url": "https://your-host.example/hooks/queues/REPLACE_WITH_QUEUE_UUID",
  "worker": "REPLACE_WITH_WORKER_SECRET",
  "folder": "/var/lib/mausbot-worker",
  "script": "/opt/mausbot-worker/demo.py",
  "sha256": "REPLACE_WITH_LOWERCASE_SHA256"
}
```

From the directory containing the reviewed demo, calculate its digest with
`python3 -I -c "import hashlib,pathlib;print(hashlib.sha256(pathlib.Path('demo.py').read_bytes()).hexdigest())"`.

Run `python3 -I worker.py /path/to/config.json --once` to process at most
one request. Omit `--once` to poll continuously. Scripts receive the exact body
on binary stdin and the stable job UUID in `MAUSBOT_JOB_ID`. The worker checks
the hash before claiming and runs the verified bytes in an isolated Python
interpreter with minimal environment, a fixed working directory and a five-minute
timeout. It discards script stdout and stderr. The sender cannot supply a file,
command, interpreter or working directory.

Python isolation and a working directory do **not** confine filesystem or
network access. Run trusted code only. Use a dedicated service account, a
restricted container or VM, read-only deployment files, a writable data volume,
a secret store and outbound rules for approved destinations. Ensure only the
required accounts can read the queue configuration. Use separate identities
for different sites when their trust boundaries differ.

The [example systemd unit](mausbot-worker.service) runs a dedicated service on
a Linux worker. Install the two Python files under `/opt/mausbot-worker`, create
the unprivileged `mausbot-worker` user and give it read access to its own
0600 configuration at `/etc/mausbot-worker.json`. The unit creates the state
directory. Install and enable the unit through your normal deployment process.
Monitor the service, queue age and review status. Keep the worker awake.
Polling can prevent a sleeping workspace from idling. There is no hosted
Python process supervisor in this integration.

## Synthetic demo

Use a disposable queue and folder. Send each of these as its own request with
a different delivery key.

```json
{"site":"demo-a","facility":"north","request":"request-1","lines":[{"sku":"gloves","qty":2,"unitCents":450}]}
```

```json
{"site":"demo-b","facility":"south","request":"request-1","lines":[{"sku":"masks","qty":2,"unitCents":450}]}
```

`demo.py` checks fixture policies and order totals, writes GL codes 5010 and
5020 to `demo.sqlite`, verifies the saved rows through a second connection and
records an audit entry. A changed quantity for the same site, facility and
reference requires review even with a fresh delivery key. All data and rules
are illustrative. The demo has no access to a purchasing site or mailbox.

## Delivery and recovery

- HTTP 202 means stored. The response contains `id` and `duplicate`.
  Check the job state before treating it as completed. HTTP 409 means the
  same key has different bytes or the queue is paused. A full queue returns
  429. Retry transient transport errors, 429 and 503 with backoff and the same
  key. Correct invalid requests or credentials before trying again.
- Each workspace has up to 16 queues, 100 unfinished jobs per queue, 256 KiB per
  input and 50,000 total pending jobs and receipts. Completed and skipped
  receipts become eligible for pruning after 30 days. Cleanup runs in batches
  on new submissions. Pending jobs retain their identity until resolved.
- A queue has one active job. The worker posts `{"claimId":"<fresh UUID>"}`
  to `/claim` under the queue URL with the worker bearer credential. A claimed
  response includes `id`, `attempt`, `expiresAt` (epoch milliseconds) and
  `body` (base64). A lost response can be retried with the same claim ID.
  Never share claim IDs between workers. Other statuses are `empty`, `paused`,
  `busy`, `waiting` and `review`.
- The worker posts `{id,claimId,action}` to `/finish`. Exit 0 means `done`.
  Exit 75 means `retry` **only** when the script knows there was no side effect.
  Delays are 5, 10 and 20 seconds. The fourth failed attempt requires review.
  Other exits and timeouts mean `review`. A lost worker blocks the queue
  for review when its 15-minute claim expires. The server checks expiry on
  access. It never automatically replays an uncertain external write.
- If a browser disconnects after Save, read the vendor's current record before
  retrying. Use a vendor idempotency key or equivalent unique business key,
  verify the result independently, and reconcile ambiguous outcomes. Stop
  the original worker before authorizing another attempt. Session expiry or
  MFA can require a human. A local receipt cannot guarantee exactly one write
  in a third-party system.

## Administration

Use the authenticated app API. The base below is `/api/automation-queues`.
Only administrators can manage queues. Each worker credential can read all
pending deliveries on its queue and acknowledge them. Producers can only submit.

| Operation | Request |
| --- | --- |
| List | `GET /api/automation-queues` |
| Inspect | `GET /:id` returns pending count, head and latest 100 transitions |
| Report | `GET /:id/report` returns counts per transition for the last 24 hours and seven days |
| Pause or resume | `POST /:id/pause` or `POST /:id/resume` |
| Rotate a credential | `POST /:id/rotate` with `{"role":"worker"}` or `{"role":"producer"}` returns a new `token` |
| Resolve a held job | `POST /:id/resolve` with `{"id":"JOB_UUID","reviewId":"CURRENT_REVIEW_UUID","action":"done"}` |
| Remove an empty queue and its history | `DELETE /:id` |

Pausing stops new requests and claims. An active worker can still finish.
Rotating the worker credential during execution can prevent acknowledgment.
A review decision uses the current head's job and review IDs. Choose `done`
after verifying the effect, `skip` to discard, or `retry` for a new attempt
cycle after confirming it is safe. Schedule the report endpoint with an
authorized internal reporting service. The returned counts are events.
Retries and approvals are separate from successful worker completions.

The local SQLite database stores credential hashes, delivery fingerprints and
an encrypted body per pending job. The AES-GCM key is held in a separate file
on the same host. Protect that host and its volume snapshots. Body data is
cleared on completion or skip. Neither the live queue database nor the key
travels in a portable workspace backup. Plan separately for host loss,
migration and external audit retention. Reconcile all in-flight jobs before
resuming a restored host. The transition history is an operational log with
bounded retention. Use an external audit system when immutable evidence is
required.
