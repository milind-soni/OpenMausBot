import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createProjectActivityReporter } from "./project-activity.ts";
import { createGateway } from "./server.ts";

const TOKEN = "project-activity-token-at-least-32-bytes";

describe("authenticated Project activity", () => {
  it("reports authenticated gateway use but not health or rejected credentials", async () => {
    let activity = 0;
    const gateway = createGateway({
      tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
      port: 0,
      workspace: mkdtempSync(join(tmpdir(), "project-activity-")),
      cuaExecutable: "unused",
      cuaSocket: "unused",
      onActivity: () => { activity++; },
    });
    await new Promise<void>(resolve => gateway.server.listen(0, "127.0.0.1", resolve));
    try {
      const address = gateway.server.address();
      assert(address && typeof address === "object");
      const url = `http://127.0.0.1:${address.port}`;
      assert.equal((await fetch(`${url}/health`)).status, 200);
      assert.equal((await fetch(`${url}/v1/capabilities`)).status, 401);
      assert.equal(activity, 0);
      assert.equal((await fetch(`${url}/v1/capabilities`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
      assert.equal(activity, 1);
    } finally {
      await gateway.close();
    }
  });

  it("keeps gateway use available when the activity API is down and retries later", async () => {
    let now = 1_000;
    const attempts: string[] = [];
    const errors: unknown[] = [];
    const reporter = createProjectActivityReporter({
      now: () => now,
      patch: async at => {
        attempts.push(at);
        if (attempts.length === 1) throw new Error("synthetic API outage");
      },
      onError: error => errors.push(error),
    });
    reporter.report();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts.length, 1);
    assert.equal(errors.length, 1);
    reporter.report();
    assert.equal(attempts.length, 1);
    now += 30_000;
    reporter.report();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts.length, 2);
  });
});
