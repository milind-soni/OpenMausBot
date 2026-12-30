import { beforeEach, expect, it, vi } from "vitest";

import { ApiError } from "@/state/api";
import { setLocale } from "./i18n";

const serverFetch = vi.hoisted(() => vi.fn());
vi.mock("./relay-server", async (original) => ({ ...await original<typeof import("./relay-server")>(), serverFetch }));
const { changedLine, joinPath, previewKind, refusalText, uploadFile } = await import("./team-files");
const limits = { uploadMax: 100 * 1024 ** 2, cap: 5 * 1024 ** 3 };

beforeEach(() => { setLocale("en"); serverFetch.mockReset(); });

it("opens pictures and plain text here, nothing else", () => {
  expect(["a.PNG", "notes.md", "roles.pdf", "Makefile"].map(previewKind)).toEqual(["picture", "text", null, null]);
  expect([joinPath("", "a.md"), joinPath("Brand", "a.md")]).toEqual(["a.md", "Brand/a.md"]);
});
it("says who did what to a file, and nothing when nobody is known", () => {
  const line = (last: object) => changedLine({ last: { at: 0, ...last } } as never, 60_000);
  expect(line({ action: "uploaded", person: "Bob" })).toMatch(/^Uploaded by Bob · /);
  expect(line({ action: "folder", person: "Bob" })).toMatch(/^Made by Bob · /);
  expect(line({ action: "changed", bot: "Payroll" })).toMatch(/^Changed by Payroll · /);
  expect(changedLine({} as never)).toBeNull();
});
it("gives the reason of a refusal in words", () => {
  const said = ["too_large", "full", "exists", "forbidden", "other"].map((code) => refusalText(new ApiError("no", 400, { code }), limits));
  expect(new Set(said).size).toBe(5);
  expect(said[0]).toContain("100");
  expect(said[1]).toContain("5");
});
it("sends one file as it is, and does not send one the team's cloud would refuse", async () => {
  serverFetch.mockResolvedValue(new Response("{}"));
  const file = new File(["hello"], "a b.txt");
  await uploadFile("Launch week", file, 10);
  expect(serverFetch).toHaveBeenCalledWith("/api/team-files/file?path=Launch%20week&name=a%20b.txt", expect.objectContaining({ method: "PUT", body: file }));
  await expect(uploadFile("", file, 2)).rejects.toMatchObject({ body: { code: "too_large" } });
  expect(serverFetch).toHaveBeenCalledTimes(1);
});
it("says a file is too large when something in front of the server refuses it without a reason of ours", async () => {
  serverFetch.mockResolvedValue(new Response("<html><title>413</title></html>", { status: 413 }));
  const refused = await uploadFile("", new File(["hello"], "big.bin"), 10).catch((error: unknown) => error);
  expect(refusalText(refused, limits)).toBe("That's too large to send. Try a smaller file or a shorter message.");
});
