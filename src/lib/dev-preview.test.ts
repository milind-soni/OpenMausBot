import { describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { devPreviewOffers, openDevPreview } from "./dev-preview";

vi.mock("./page-open", () => ({ requestPanelPage: vi.fn() }));
const { requestPanelPage } = await import("./page-open");

let next = 0;
const user = (text: string): Message => ({ id: `u${++next}`, role: "user", kind: "text", text }) as Message;
const reply = (text: string, fields: Partial<Message> = {}): Message => ({ id: `b${++next}`, role: "bot", kind: "text", text, ...fields }) as Message;
const tool = (output: string): Message => ({ id: `a${++next}`, role: "bot", kind: "activity", tool: { name: "Bash", output } }) as Message;
const ports = (offers: Map<string, Array<{ port: number }>>) => Object.fromEntries([...offers].map(([id, links]) => [id, links.map((link) => link.port)]));

describe("devPreviewOffers", () => {
  it("offers a dev server under the reply that names it, on a non-default port", () => {
    const answer = reply("Started it: http://localhost:4321/ (Astro).");
    expect(ports(devPreviewOffers([user("start the site"), answer]))).toEqual({ [answer.id]: [4321] });
  });

  it("offers what the turn's work printed when the reply does not repeat the address", () => {
    const answer = reply("The dev server is up.");
    const offers = devPreviewOffers([user("run it"), tool("> next dev\n  ▲ Next.js 15\n  - Local:   http://localhost:3000\n"), answer]);
    expect(offers.get(answer.id)).toEqual([{ url: "http://localhost:3000/", port: 3000 }]);
  });

  it("keeps an earlier turn's printed address out of a later turn", () => {
    const first = reply("Done.");
    const second = reply("Renamed the button.");
    const offers = devPreviewOffers([user("run it"), tool("Local: http://localhost:5173/"), first, user("rename the button"), second]);
    expect(ports(offers)).toEqual({ [first.id]: [5173] });
  });

  it("offers the addresses a clipped step kept, which its shown output no longer has", () => {
    const answer = reply("Ready.");
    const clipped = { ...tool("vite building…"), tool: { name: "Bash", output: "vite building…", clipped: true, previews: ["http://localhost:5173/"] } } as Message;
    expect(ports(devPreviewOffers([user("run it"), clipped, answer]))).toEqual({ [answer.id]: [5173] });
  });

  it("keeps what the work printed across a message that steers the running turn", () => {
    const answer = reply("Ready.");
    const steer = { ...user("use the blue theme"), steered: true } as Message;
    expect(ports(devPreviewOffers([user("run it"), tool("Local: http://localhost:5173/"), steer, answer]))).toEqual({ [answer.id]: [5173] });
  });

  it("offers each port once, under the newest reply that names it", () => {
    const older = reply("Running at http://localhost:5173/ and the API at http://localhost:8787/.");
    const newer = reply("Restarted: http://localhost:5173/");
    expect(ports(devPreviewOffers([older, user("restart"), newer]))).toEqual({ [older.id]: [8787], [newer.id]: [5173] });
  });

  it("offers nothing for a streaming reply, a published page's card or a template, nor for public sites", () => {
    expect(devPreviewOffers([
      reply("http://localhost:5173/", { id: "live:1" }),
      reply("http://localhost:5174/", { publishedPage: { state: "live" } as Message["publishedPage"] }),
      reply("http://localhost:5175/", { template: {} as Message["template"] }),
      reply("Live at https://bright-bakery.netlify.app/"),
    ]).size).toBe(0);
  });
});

describe("openDevPreview", () => {
  it("asks the bot's browser for a new tab at the address as written and shows that browser", () => {
    const show = vi.fn();
    openDevPreview(show, "pepper", "http://localhost:4321/");
    expect(requestPanelPage).toHaveBeenCalledWith("pepper", "http://localhost:4321/");
    expect(show).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
  });
});
