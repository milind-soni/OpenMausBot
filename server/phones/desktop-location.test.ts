import { expect, it } from "vitest";
import type { ParentMessageListener } from "../parent-port.ts";
import { locationBridge } from "./desktop-location.ts";

it("matches only the live request and returns validated coordinates alone", async () => {
  let receive!: ParentMessageListener;
  let id = "";
  const read = locationBridge({
    seal() {},
    on(_, listener) { receive = listener; },
    postMessage(message) { id = (message as { id: string }).id; },
  });
  const point = { latitude: 0, longitude: 30, accuracy: 10 };
  const type = "desktop-location-result";
  const first = read("Helper");
  const old = id;
  expect(await read("Other")).toBeNull();
  receive({ data: { id, type, point: { ...point, latitude: 200 } } });
  expect(await first).toBeNull();
  const next = read("Helper");
  receive({ data: { id: old, type, point: null } });
  receive({ data: { id, type, point: { ...point, extra: true } } });
  expect(await next).toEqual(point);
});
