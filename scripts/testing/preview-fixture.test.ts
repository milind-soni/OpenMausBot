import { expect, it } from "vitest";
import { mountPreview } from "./preview-fixture.ts";

it("leaves SIGTERM to the launcher, which closes its browser and server on it", async () => {
  const before = process.listeners("SIGTERM");
  const preview = await mountPreview({ info: { url: "http://127.0.0.1:9" } }, { entry: "/src/main.tsx", route: "/__preview.html", title: "Preview", logLevel: "silent" });
  try { expect(process.listeners("SIGTERM")).toEqual(before); }
  finally { await preview.close(); }
});
