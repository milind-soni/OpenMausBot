// Real server: a phone learns Show tool calls from the stream's hello, and a change from the config frame that follows it.
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { openSse } from "./testing/sse.ts";

it("says Show tool calls in every hello and in the config frame a change sends", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  const { url } = fixture.info;
  try {
    const first = await openSse(`${url}/api/events`, { origin: url });
    try {
      expect(await first.until((frame) => frame.kind === "hello")).toMatchObject({ showToolCalls: false });
      const response = await fetch(`${url}/api/config`, { method: "PATCH", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify({ features: { showToolCalls: true } }) });
      expect(response.ok).toBe(true);
      const config = await first.until((frame) => frame.kind === "config" && frame.features?.showToolCalls === true);
      expect(config).toBeTruthy();
    } finally { first.close(); }

    const again = await openSse(`${url}/api/events`, { origin: url });
    try {
      expect(await again.until((frame) => frame.kind === "hello")).toMatchObject({ showToolCalls: true });
    } finally { again.close(); }
  } finally {
    await fixture.close();
  }
}, 120_000);
