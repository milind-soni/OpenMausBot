import { describe, expect, it } from "vitest";

import { brokerClient } from "./app-trigger-broker.ts";

const answering = (status: number) => {
  const sent: Array<{ url: string; method?: string; body?: unknown }> = [];
  const client = brokerClient(() => ({ url: "https://broker.test", token: "t" }), async (input, init) => {
    sent.push({ url: String(input), method: init?.method, body: init?.body });
    return Response.json({ error: "no" }, { status });
  });
  return { client, sent };
};

describe("create", () => {
  it("passes followOnly on, and leaves it out for an older service", async () => {
    for (const answer of [{ triggerId: "ti_1", followOnly: false }, { triggerId: "ti_1" }]) {
      const client = brokerClient(() => ({ url: "https://broker.test", token: "t" }), async () => Response.json({ ...answer, slug: "S" }, { status: 201 }));
      await expect(client.create({ slug: "S", connectedAccountId: "ca_1", config: {} })).resolves.toEqual(answer);
    }
  });
});

describe("follow", () => {
  it("sends the whole list", async () => {
    const { client, sent } = answering(200);
    await expect(client.follow("ti_1", ["a"])).resolves.toBe("done");
    expect(sent).toEqual([{ url: "https://broker.test/v1/triggers/ti_1/follow", method: "PUT", body: '{"conversations":["a"]}' }]);
  });

  it("an older service answers unsupported, not an error", async () => {
    for (const status of [404, 501]) {
      await expect(answering(status).client.follow("ti_1", null)).resolves.toBe("unsupported");
    }
    for (const status of [429, 500, 503]) {
      await expect(answering(status).client.follow("ti_1", null)).rejects.toMatchObject({ status, transient: true });
    }
    await expect(answering(501).client.create({ slug: "S", connectedAccountId: "ca_1", config: {}, conversations: [] })).rejects.toMatchObject({ status: 501, transient: false });
  });
});
