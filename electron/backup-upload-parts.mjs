// A backup file given to this computer's server in parts (server/workspace-backup-transfer.ts): the server ends any one
// request whose body takes over five minutes to arrive, and a backup of tens of GB can take longer even from the same disk.
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

/** One part; under the server's limit for a part. */
export const PART_BYTES = 16 * 1024 ** 2;
/** How many times in a row the server may say a part was not the next one before the upload gives up. */
const MAX_REALIGNS = 5;

/**
 * `file` (`bytes` long), uploaded part by part. The answer is the server's refusal of a part, or `{ id }` of the whole
 * upload, as the single-request upload answered. An upload that does not end whole is cancelled at the server (`drop`,
 * where given), which then keeps nothing of it.
 * @param {string} file
 * @param {number} bytes
 * @param {(route: string, body: Buffer) => Promise<{ ok: boolean, status: number, body: any }>} put
 * @param {{ partBytes?: number, id?: string, drop?: (route: string) => Promise<unknown> }} [options]
 */
export async function uploadInParts(file, bytes, put, { partBytes = PART_BYTES, id = randomUUID(), drop } = {}) {
  let whole = false;
  try {
    const said = await sendParts(file, bytes, put, partBytes, id);
    whole = said.ok && said.body?.id === id;
    return said;
  } finally {
    if (!whole && drop) await Promise.resolve().then(() => drop(`/api/workspace-backup/uploads/${id}`)).catch(() => {});
  }
}

async function sendParts(file, bytes, put, partBytes, id) {
  const handle = await open(file, "r");
  try {
    let offset = 0, realigned = 0;
    for (;;) {
      const part = Buffer.allocUnsafe(Math.min(partBytes, bytes - offset));
      let read = 0;
      while (read < part.length) {
        const { bytesRead } = await handle.read(part, read, part.length - read, offset + read);
        if (!bytesRead) throw new Error("The backup file is shorter than it was.");
        read += bytesRead;
      }
      const said = await put(`/api/workspace-backup/uploads/${id}?offset=${offset}&total=${bytes}`, part);
      const received = said.body?.received;
      // Out of turn (an answer was lost): the server says where the upload stands.
      if (said.status === 409 && Number.isSafeInteger(received) && received >= 0 && received < bytes && said.body?.total === bytes && ++realigned <= MAX_REALIGNS) { offset = received; continue; }
      if (!said.ok || !Number.isSafeInteger(received)) return said;
      if (said.body.complete === true) return { ...said, body: { id } };
      if (received <= offset) return { ok: false, status: said.status, body: { error: "This computer's server did not take the backup." } };
      offset = received;
      realigned = 0;
    }
  } finally { await handle.close(); }
}
