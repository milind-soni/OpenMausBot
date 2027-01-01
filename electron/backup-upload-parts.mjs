// A backup file given to this computer's server in parts (server/workspace-backup-transfer.ts): the server ends any one
// request whose body takes over five minutes to arrive, and a backup of tens of GB can take longer even from the same disk.
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";

/** One part; under the server's limit for a part. */
export const PART_BYTES = 16 * 1024 ** 2;
/** Limit out-of-turn replies that do not advance the upload's high-water mark. */
const MAX_REALIGNS = 5;
const MAX_PART_RETRIES = 5;
const backoff = (attempt) => Math.min(16_000, 1_000 * 2 ** (attempt - 1));
const temporaryStatus = (status) => [408, 425, 429, 502, 503, 504].includes(status);

/**
 * `file` (`bytes` long), uploaded part by part. The answer is the server's refusal of a part, or `{ id }` of the whole
 * upload, as the single-request upload answered. An upload that does not end whole is cancelled at the server (`drop`,
 * where given), which then keeps nothing of it.
 * @param {string} file
 * @param {number} bytes
 * @param {(route: string, body: Buffer) => Promise<{ ok: boolean, status: number, body: any }>} put
 * @param {{ partBytes?: number, id?: string, drop?: (route: string) => Promise<unknown>, wait?: (ms: number) => Promise<unknown> }} [options]
 */
export async function uploadInParts(file, bytes, put, { partBytes = PART_BYTES, id = randomUUID(), drop, wait = pause } = {}) {
  let whole = false;
  try {
    const said = await sendParts(file, bytes, put, partBytes, id, wait);
    whole = said.ok && said.body?.id === id;
    return said;
  } finally {
    if (!whole && drop) await Promise.resolve().then(() => drop(`/api/workspace-backup/uploads/${id}`)).catch(() => {});
  }
}

async function putPart(put, route, part, wait) {
  for (let failures = 0; ; failures++) {
    try {
      const said = await put(route, part);
      if (!temporaryStatus(said.status) || failures === MAX_PART_RETRIES) return said;
    } catch (error) {
      if (!(error instanceof TypeError || error?.name === "TimeoutError") || failures === MAX_PART_RETRIES) throw error;
    }
    await wait(backoff(failures + 1));
  }
}

async function sendParts(file, bytes, put, partBytes, id, wait) {
  const handle = await open(file, "r");
  try {
    let offset = 0, furthest = 0, realigned = 0;
    for (;;) {
      const part = Buffer.allocUnsafe(Math.min(partBytes, bytes - offset));
      let read = 0;
      while (read < part.length) {
        const { bytesRead } = await handle.read(part, read, part.length - read, offset + read);
        if (!bytesRead) throw new Error("The backup file is shorter than it was.");
        read += bytesRead;
      }
      const said = await putPart(put, `/api/workspace-backup/uploads/${id}?offset=${offset}&total=${bytes}`, part, wait);
      const received = said.body?.received;
      // Out of turn (an answer was lost): the server says where the upload stands.
      if (said.status === 409 && Number.isSafeInteger(received) && received >= 0 && received < bytes && said.body?.total === bytes) {
        if (received <= furthest && ++realigned > MAX_REALIGNS) return said;
        if (received === offset) await wait(backoff(realigned));
      } else {
        if (!said.ok || !Number.isSafeInteger(received)) return said;
        if (said.body.complete === true) return { ...said, body: { id } };
        if (received <= offset) return { ok: false, status: said.status, body: { error: "This computer's server did not take the backup." } };
      }
      // A rewind and replay of the same bytes must not reset the retry budget.
      if (received > furthest) {
        furthest = received;
        realigned = 0;
      }
      offset = received;
    }
  } finally { await handle.close(); }
}
