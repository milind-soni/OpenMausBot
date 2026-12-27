import { afterEach, expect, it, vi } from "vitest";
import { smallMessageFileSide, smallPictureBeneath, smallPictureSrc } from "./small-picture";

const on = (hostname: string, dpr = 2) => { vi.stubGlobal("location", { hostname }); vi.stubGlobal("devicePixelRatio", dpr); };
afterEach(() => vi.unstubAllGlobals());
const PICTURE = "/api/attachments/0f-1.jpg", SCREEN = "/api/threads/t1/messages/m1/image", LINKED = "/api/threads/t1/messages/m1/file?preview=1&ref=4";

it("over a network, a picture drawn small is asked for as small as this screen can show", () => {
  on("app.example.com");
  expect(smallPictureSrc(PICTURE, 40)).toBe(`${PICTURE}?side=288`);
  expect(smallPictureSrc(PICTURE, 144)).toBe(`${PICTURE}?side=288`);
  expect(smallPictureSrc(PICTURE, 145)).toBe(`${PICTURE}?side=768`);
  expect(smallPictureSrc(PICTURE, 385)).toBe(PICTURE);
  expect(smallPictureSrc(SCREEN, 48)).toBe(`${SCREEN}?side=288`);
  expect(smallPictureSrc(LINKED, 48)).toBe(`${LINKED}&side=288`);
  expect(smallMessageFileSide("t1", 32)).toBe(288);
  expect(smallPictureBeneath(PICTURE)).toEqual({ backgroundImage: `url("${PICTURE}?side=768")`, backgroundSize: "100% 100%" });
  on("app.example.com", 3);
  expect(smallPictureSrc(PICTURE, 144)).toBe(`${PICTURE}?side=288`);
  expect(smallPictureSrc(PICTURE, 288)).toBe(`${PICTURE}?side=768`);
  expect(smallPictureSrc(PICTURE, 385)).toBe(PICTURE);
});

it.each(["localhost", "127.0.0.1", "[::1]"])("on the computer the server runs on (%s) every picture is asked for as it is", (host) => {
  on(host);
  for (const src of [PICTURE, SCREEN, LINKED]) expect(smallPictureSrc(src, 40)).toBe(src);
  expect(smallPictureBeneath(PICTURE)).toBeUndefined();
  expect(smallMessageFileSide("t1", 32)).toBeNull();
});

it("the desktop app showing another computer's server through a loopback address counts as over a network", () => {
  on("127.0.0.1");
  for (const [app, src] of [[{}, `${PICTURE}?side=288`], [{ remoteClient: { active: true } }, `${PICTURE}?side=288`], [{ remoteClient: { active: false } }, PICTURE]] as const) {
    vi.stubGlobal("window", { ogb: app });
    expect(smallPictureSrc(PICTURE, 40)).toBe(src);
  }
});

it("a file of a place this computer stands in for crosses the network all the same", () => {
  on("127.0.0.1");
  expect(smallPictureSrc("/api/attachments/cloud--0f-1.jpg", 40)).toBe("/api/attachments/cloud--0f-1.jpg?side=288");
  expect(smallMessageFileSide("cloud:t1", 32)).toBe(288);
});

it("nothing else is touched: a preview in memory, someone else's address, a file that is no picture", () => {
  on("app.example.com");
  for (const src of ["blob:https://app.example.com/1", "data:image/png;base64,AA", "https://elsewhere.example/api/attachments/a.png", "/icon.png", "/api/attachments/0f-1.gif", "/api/attachments/0f-1.webp", "/api/threads/t1/messages/m1/file?media=x", `${PICTURE}?side=288`, "/api/team/people/p_1/picture?v=1"]) {
    expect(smallPictureSrc(src, 40)).toBe(src);
  }
});
