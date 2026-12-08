// The v2 stream on real Chrome, through its routes and a real WebSocket, as the desktop panel uses it: the page fills
// the panel at the screen's real scale and every drag ends sharp, a zoom follows new tabs, the person answers the
// page's file picker and dropdown lists, takes its downloads and its copied text.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { json, readBody } from "../../harness/http.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { createBrowserViewerRoutes } from "../../routes/browser-viewers.ts";
import { dispatchRoutes } from "../../routes/table.ts";
import { createUpgrades } from "../../routes/upgrades.ts";
import { hostTimeout } from "../../testing/host-timeout.ts";
import { FixtureServer } from "../cdp/testing/fixtures.ts";
import { CHROME } from "../cdp/testing/real-chrome.ts";
import type { BrowserTarget } from "../service.ts";
import { jpegSize, startService, until, type RealService } from "../testing/real-service.ts";
import { StreamV2 } from "./stream-v2.ts";

const suite = CHROME ? describe : describe.skip;
const LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
/** CDP modifier bits. */
const META = 4;
const CONTROL = 2;
const COPY_MODIFIER = process.platform === "darwin" ? META : CONTROL;

const STILL = `<!doctype html><title>still</title><style>html,body{margin:0;height:100%;background:#fff;font:16px system-ui}</style><p>still page</p>`;
const REPORT = `<!doctype html><title>report</title><style>html,body{margin:0;height:100%}#c{position:absolute;left:50%;top:50%;width:80px;height:80px;margin:-40px 0 0 -40px;background:#c33}</style><div id="c"></div>
<script>addEventListener("mousedown", (event) => { document.title = "at " + event.clientX + "," + event.clientY + (event.target.id === "c" ? " hit" : " miss") + " of " + innerWidth + "x" + innerHeight; });</script>`;
const ANIMATED = `<!doctype html><title>animated</title><style>@keyframes spin{to{transform:rotate(360deg)}}#s{width:60px;height:60px;background:#36c;animation:spin 1s linear infinite}</style><div id="s"></div>`;
const FORM = `<!doctype html><title>form</title><style>body{margin:0}#f{position:absolute;left:20px;top:20px;width:240px;height:40px}#s{position:absolute;left:20px;top:100px;width:200px;height:30px}#d{position:absolute;left:20px;top:160px}#p{position:absolute;left:20px;top:220px;margin:0}</style>
<input id="f" type="file" multiple accept=".txt,text/plain">
<select id="s"><option>Apple</option><option>Banana</option><option>Cherry</option></select>
<a id="d" href="/report.csv">report</a>
<p id="p">copy these words</p>
<script>document.getElementById("s").addEventListener("change", (event) => { document.title = "chose " + event.target.value; });</script>`;

interface Client {
  socket: WebSocket;
  frames: Array<{ width: number; height: number }>;
  messages: Array<Record<string, unknown>>;
  send(message: Record<string, unknown>): void;
  next<T extends Record<string, unknown>>(type: string, after?: number): Promise<T>;
  close(): Promise<void>;
}

suite("the v2 stream on real Chrome", () => {
  let fx: FixtureServer;
  let real: RealService;
  let server: Server;
  let origin = "";
  let target: BrowserTarget;
  let stream: StreamV2;
  let sessions = 0;
  const clients = new Set<Client>();

  beforeAll(async () => {
    fx = await FixtureServer.start();
    fx.route("/report.csv", { body: "a,b\n1,2\n", type: "text/csv", headers: { "content-disposition": "attachment; filename=\"report.csv\"" } });
    real = await startService({ screen: { width: 2560, height: 1600, deviceScaleFactor: 2 } });
    stream = new StreamV2({ service: real.service });
    const upgrades = createUpgrades();
    const route = createBrowserViewerRoutes({
      upgrades,
      dataDir: real.dataDir,
      person: () => "local-owner",
      viewers: {
        open: async () => {},
        action: async () => ({ ok: true }),
        stream: ({ session: _session, spec: _spec, ...request }) => { stream.open({ ...request, target }); return true; },
        desktop: () => false,
        fileChooserOffered: (_browser, owner, chooser) => real.service.fileChooserOffered(target.session, owner, chooser),
        answerFileChooser: (_browser, owner, chooser, paths) => real.service.answerFileChooser(target.session, owner, chooser, paths),
        download: (_browser, id) => real.service.download(target.session, id),
      },
      audience: () => "team",
      browser: async (botId) => ({ botId, session: target.session, spec: { command: "omb-cdp", args: [target.key], env: {} } }),
      authorize: async () => null,
      current: () => true,
      restartRefusal: () => null,
    });
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!await dispatchRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: LOOPBACK, json, readBody })) json(res, 404, { error: "no route" });
    };
    server = createServer((req, res) => void handle(req, res));
    upgrades.attach(server, handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, hostTimeout(240_000));

  afterAll(async () => {
    // A test that failed midway leaves its socket open, and the server's close waits for every upgraded socket.
    for (const client of clients) await client.close();
    await new Promise<void>((resolve) => { if (!server) resolve(); else { server.close(() => resolve()); server.closeAllConnections(); } });
    await real?.close();
    await fx?.close();
  });

  async function opened(path: string, html: string): Promise<BrowserTarget> {
    target = { session: `stream-${++sessions}`, key: `bot:stream-${sessions}` };
    const result = await real.call(target, "agent_browser_open", { url: fx.page(path, html) });
    expect(result.isError, real.text(result)).toBeUndefined();
    return target;
  }

  function connect(query: string): Promise<Client> {
    const socket = new WebSocket(`ws://${origin}/api/bots/pepper/browser/stream?${query}`);
    socket.binaryType = "arraybuffer";
    const client: Client = {
      socket,
      frames: [],
      messages: [],
      send: (message) => socket.send(JSON.stringify(message)),
      next: (type, after = 0) => until(() => client.messages.slice(after).find((message) => message.type === type), (found) => found !== undefined) as never,
      close: async () => {
        if (socket.readyState === WebSocket.CLOSED) return;
        const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
        socket.close();
        await closed;
      },
    };
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        client.messages.push(JSON.parse(event.data) as Record<string, unknown>);
        return;
      }
      // Acknowledged on arrival, as the panel does.
      socket.send("{\"type\":\"ack\"}");
      client.frames.push(jpegSize(Buffer.from(event.data as ArrayBuffer)));
    });
    clients.add(client);
    return new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(client));
      socket.addEventListener("error", () => reject(new Error("the stream did not open")));
    });
  }

  const pageSize = () => real.peek<[number, number, number]>(target, "[innerWidth, innerHeight, devicePixelRatio]");
  const same = (expected: unknown[]) => (actual: unknown[]) => JSON.stringify(actual) === JSON.stringify(expected);
  const takeControl = async (client: Client) => {
    client.send({ type: "takeControl" });
    await until(() => client.messages.filter((message) => message.type === "control").at(-1), (control) => control?.controller === "you");
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const click = (client: Client, x: number, y: number) => {
    client.send({ type: "mouse", action: "move", x, y, button: "none", buttons: 0, clickCount: 0, modifiers: 0 });
    client.send({ type: "mouse", action: "down", x, y, button: "left", buttons: 1, clickCount: 1, modifiers: 0 });
    client.send({ type: "mouse", action: "up", x, y, button: "left", buttons: 0, clickCount: 1, modifiers: 0 });
  };

  it("fills the panel: a 1600x1000 panel gets a 1600x1000 page and 3200x2000 frames on a 2x screen, and follows its resizes", async () => {
    await opened("/animated", ANIMATED + "<style>@media(max-width: 500px){#s{background:green}}</style>");
    const reflow = () => real.peek<boolean>(target, "matchMedia('(max-width: 500px)').matches");
    expect(await pageSize()).toEqual([1280, 800, 2]);
    expect(await reflow()).toBe(false);
    const client = await connect("width=1600&height=1000&maxWidth=3200&maxHeight=2000");
    await until(pageSize, same([1600, 1000, 2]));
    await until(() => client.frames.at(-1), (frame) => frame?.width === 3200 && frame.height === 2000);
    expect(client.messages).toContainEqual(expect.objectContaining({ type: "viewport", width: 1600, height: 1000 }));
    // Watching is enough to size the page; nobody has to take control for it.
    client.send({ type: "resize", width: 1200, height: 900 });
    await until(pageSize, same([1200, 900, 2]));
    await until(() => client.frames.at(-1), (frame) => frame?.width === 2400 && frame.height === 1800);
    // A narrow, tall panel reflows at its own width and still paints at the device scale.
    client.send({ type: "resize", width: 400, height: 750 });
    await until(pageSize, same([400, 750, 2]));
    expect(await reflow()).toBe(true);
    await until(() => client.frames.at(-1), (frame) => frame?.width === 800 && frame.height === 1500);
    expect(client.messages.filter((message) => message.type === "viewport").at(-1)).toMatchObject({ width: 400, height: 750 });
    await client.close();
    await until(pageSize, same([1280, 800, 2]));
  }, hostTimeout(90_000));

  it("ends every drag of the panel on a sharp frame of the final size, on a page that never repaints by itself", async () => {
    await opened("/still", STILL);
    const client = await connect("width=1200&height=800&maxWidth=3200&maxHeight=2000");
    await until(pageSize, same([1200, 800, 2]));
    for (let trial = 0; trial < 6; trial++) {
      const grow = trial % 2 === 0;
      const sizes = Array.from({ length: 10 }, (_, step) => (grow ? [1240 + step * 40, 820 + step * 20] : [1560 - step * 40, 980 - step * 20]));
      for (const [width, height] of sizes) {
        client.send({ type: "resize", width, height });
        await sleep(150);
      }
      const [width, height] = sizes.at(-1)!;
      await until(pageSize, same([width, height, 2]));
      await until(() => client.frames.at(-1), (frame) => frame?.width === width! * 2 && frame.height === height! * 2, 3_000);
    }
    await client.close();
  }, hostTimeout(120_000));

  it("keeps the page of the person holding the browser when another view opens, and raises a frame cap in place", async () => {
    await opened("/held", STILL);
    const holder = await connect("width=1200&height=800&maxWidth=2400&maxHeight=1600");
    await takeControl(holder);
    await until(pageSize, same([1200, 800, 2]));
    // The same person's second panel watches their hold: the page keeps the size of the one it is used from.
    const other = await connect("width=700&height=1000&maxWidth=1400&maxHeight=2000");
    await until(() => other.messages.filter((message) => message.type === "control").at(-1), (control) => control?.controller === "agent" && control.owned === true && control.controlling === false);
    await sleep(1_000);
    expect(await pageSize()).toEqual([1200, 800, 2]);
    await other.close();
    holder.send({ type: "resize", width: 1512, height: 900 });
    holder.send({ type: "frameCap", maxWidth: 3024, maxHeight: 1800 });
    await until(() => holder.frames.at(-1), (frame) => frame?.width === 3024 && frame.height === 1800);
    expect(holder.messages.filter((message) => message.type === "control").at(-1)).toMatchObject({ controller: "you" });
    expect(real.service.heldBy(target.session)).not.toBeNull();
    await holder.close();
  }, hostTimeout(90_000));

  it("shares a signed-in fixture tab and keeps its form, scroll and hold through a dropped stream", async () => {
    await opened("/shared", `<!doctype html><title>signed out</title><style>body{height:3000px;margin:0}form{position:fixed;top:40px;left:40px}button{width:100px;height:36px}input{height:32px}</style><form><button type="button">Sign in</button><input aria-label="Fixture note"></form><script>document.querySelector("button").onclick=()=>{document.cookie="proof=editor; SameSite=Lax";document.title="signed in"};document.querySelector("input").oninput=(event)=>{document.title="signed in: "+event.target.value};</script>`);
    const desktop = await connect("width=1400&height=900&maxWidth=2800&maxHeight=1800");
    await takeControl(desktop);
    await until(pageSize, same([1400, 900, 2]));
    click(desktop, 70, 52);
    await until(() => real.peek<string>(target, "document.title"), (title) => title === "signed in");

    const web = await connect("width=1450&height=920&maxWidth=2900&maxHeight=1840");
    await until(() => web.messages.filter((message) => message.type === "control").at(-1), (control) => control?.owned === true && control.controller === "agent");
    await until(() => web.frames.length, (count) => count > 0);
    expect(web.messages).toContainEqual(expect.objectContaining({ type: "tabs", tabs: [expect.objectContaining({ url: expect.stringMatching(/\/shared$/), active: true })] }));
    expect(await pageSize()).toEqual([1400, 900, 2]);
    await takeControl(web);
    await until(pageSize, same([1450, 920, 2]));
    click(web, 180, 52);
    web.send({ type: "text", text: "shared draft" });
    await until(() => real.peek<string>(target, "document.title"), (title) => title === "signed in: shared draft");
    web.send({ type: "wheel", x: 400, y: 400, deltaY: 300, deltaX: 0, modifiers: 0 });
    const scroll = await until(() => real.peek<number>(target, "scrollY"), (y) => y === 300);
    await desktop.close();
    await until(() => stream.size, (count) => count === 1);

    const dropped = new Promise((resolve) => web.socket.addEventListener("close", resolve, { once: true }));
    web.socket.terminate();
    await dropped;
    await until(() => stream.size, (count) => count === 0);
    expect(real.service.heldBy(target.session)).not.toBeNull();
    const reopened = await connect("width=1450&height=920&maxWidth=2900&maxHeight=1840");
    await until(() => reopened.messages.filter((message) => message.type === "control").at(-1), (control) => control?.controller === "you");
    await until(() => reopened.frames.length, (count) => count > 0);
    expect(await pageSize()).toEqual([1450, 920, 2]);
    expect(await real.peek<unknown[]>(target, "[document.cookie, document.querySelector('input').value, scrollY]")).toEqual(["proof=editor", "shared draft", scroll]);
    reopened.send({ type: "releaseControl" });
    await until(() => real.service.heldBy(target.session), (owner) => owner === null);
    await reopened.close();
  }, hostTimeout(90_000));

  it("zooms a tab the person opens after zooming, so their click lands where they aim", async () => {
    await opened("/zoom", STILL);
    const client = await connect("width=1500&height=900&maxWidth=3000&maxHeight=1800");
    await takeControl(client);
    await until(pageSize, same([1500, 900, 2]));
    client.send({ type: "zoom", factor: 1.5 });
    await until(pageSize, same([1000, 600, 3]));
    const told = client.messages.filter((message) => message.type === "viewport").length;
    client.send({ type: "tabNew", url: fx.page("/zoom-tab", REPORT) });
    await until(() => real.peek<string>(target, "document.title"), (title) => title === "report");
    await until(pageSize, same([1000, 600, 3]));
    await until(() => client.messages.filter((message) => message.type === "viewport").slice(told).at(-1), (message) => message?.width === 1000 && message.height === 600 && message.zoom === 1.5);
    click(client, 500, 300);
    expect(await until(() => real.peek<string>(target, "document.title"), (title) => title.startsWith("at "))).toBe("at 500,300 hit of 1000x600");
    await client.close();
  }, hostTimeout(90_000));

  it("plays the picture in picture of the person holding a zoomed page, whose smaller stills leave the zoom alone", async () => {
    await opened("/pip", ANIMATED);
    const panel = await connect("width=1500&height=900&maxWidth=3000&maxHeight=1800");
    await takeControl(panel);
    panel.send({ type: "zoom", factor: 1.5 });
    await until(pageSize, same([1000, 600, 3]));
    const pip = await connect("maxWidth=1280&maxHeight=1280&interactive=false");
    await until(() => pip.frames.length, (count) => count >= 5);
    await sleep(1_000);
    expect(await pageSize()).toEqual([1000, 600, 3]);
    await pip.close();
    await panel.close();
  }, hostTimeout(90_000));

  it("sends the page's file picker to the person holding the browser, and their files to the page", async () => {
    await opened("/form", FORM);
    const client = await connect("width=1280&height=800&maxWidth=2560&maxHeight=1600");
    await takeControl(client);
    click(client, 120, 40);
    const chooser = await client.next<{ id: string; multiple: boolean; accept: string }>("fileChooser");
    expect(chooser).toMatchObject({ multiple: true, accept: ".txt,text/plain" });
    const body = new FormData();
    body.append("file", new File(["hello"], "notes.txt", { type: "text/plain" }));
    const answered = await fetch(`http://${origin}/api/bots/pepper/browser/upload?chooser=${chooser.id}`, { method: "POST", body });
    expect(answered.status).toBe(204);
    await until(() => real.peek<string[]>(target, "[...document.getElementById('f').files].map((file) => file.name)"), same(["notes.txt"]));
    await client.next("fileChooserClosed");
    // The route refuses an answered picker before reading the body and closes the connection. Node's fetch streams a
    // FormData body after the headers, and on Linux that late write can meet the closed socket (EPIPE) and fail the
    // fetch before it returns the 409; the same form sent whole goes out in one write, so only the answer is tested.
    const whole = new Response(body);
    const again = await fetch(`http://${origin}/api/bots/pepper/browser/upload?chooser=${chooser.id}`, {
      method: "POST", headers: { "content-type": whole.headers.get("content-type")! }, body: new Uint8Array(await whole.arrayBuffer()),
    });
    expect(again.status).toBe(409);
    await client.close();
  }, hostTimeout(90_000));

  it("draws a dropdown list for the viewer, and puts the option chosen there into the page", async () => {
    await opened("/form-select", FORM);
    const client = await connect("width=1280&height=800&maxWidth=2560&maxHeight=1600");
    await takeControl(client);
    click(client, 60, 115);
    const popup = await client.next<{ id: string; options: Array<{ label: string }>; selectedIndex: number; rect: { x: number; y: number; width: number; height: number } }>("selectPopup");
    expect(popup.options.map((option) => option.label)).toEqual(["Apple", "Banana", "Cherry"]);
    expect(popup.selectedIndex).toBe(0);
    expect(popup.rect).toMatchObject({ x: 20, y: 100, width: 200, height: 30 });
    client.send({ type: "selectChoose", id: popup.id, index: 2 });
    await until(() => real.peek<string>(target, "document.title"), (title) => title === "chose Cherry");
    await client.close();
  }, hostTimeout(90_000));

  it("leaves a phone's press on a list to the page, as the v1 view always did", async () => {
    await opened("/form-phone", FORM.replace("</script>", "document.getElementById(\"s\").addEventListener(\"mousedown\", () => { document.title = \"pressed\"; });</script>"));
    const outputs: string[] = [];
    const viewer = await real.service.attachViewer(target, { owner: "phone", canOperate: true, maxWidth: 1280, maxHeight: 1280, pace: "lo" }, (output) => {
      outputs.push(output.type);
      if (output.type === "frame") output.ack();
    });
    await viewer.input({ type: "takeControl" });
    await viewer.input({ type: "mouse", action: "down", x: 60, y: 115, button: "left", buttons: 1, clickCount: 1, modifiers: 0 });
    await viewer.input({ type: "mouse", action: "up", x: 60, y: 115, button: "left", buttons: 0, clickCount: 1, modifiers: 0 });
    await until(() => real.peek<string>(target, "document.title"), (title) => title === "pressed");
    expect(outputs).not.toContain("selectPopup");
    await viewer.input({ type: "releaseControl" });
    await viewer.close();
  }, hostTimeout(90_000));

  it("offers what the page downloaded to the person holding the browser, and serves the file", async () => {
    await opened("/form-download", FORM);
    const client = await connect("width=1280&height=800&maxWidth=2560&maxHeight=1600");
    await takeControl(client);
    click(client, 35, 168);
    const offered = await client.next<{ id: string; fileName: string; sizeBytes: number }>("download");
    expect(offered).toMatchObject({ fileName: "report.csv", sizeBytes: 8 });
    const file = await fetch(`http://${origin}/api/bots/pepper/browser/download/${offered.id}`);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("a,b\n1,2\n");
    await client.close();
  }, hostTimeout(90_000));

  it("tells a touch viewer which points take text, a field's label text included", async () => {
    const FIELDS = `<!doctype html><title>fields</title><style>body{margin:0;font:16px system-ui}label,p,input,textarea,div{position:absolute;left:20px;margin:0}</style>
<label style="top:20px"><span>Email</span> <input style="position:static"></label>
<label style="top:80px"><span>Agree</span> <input type="checkbox" style="position:static"></label>
<textarea style="top:140px;width:200px;height:40px"></textarea>
<input style="top:200px" readonly>
<p style="top:260px">plain words</p>
<div contenteditable style="top:320px;width:200px;height:30px"><b>rich</b></div>`;
    await opened("/fields", FIELDS);
    const client = await connect("width=1280&height=800&maxWidth=2560&maxHeight=1600");
    await takeControl(client);
    const probe = async (x: number, y: number) => {
      const after = client.messages.length;
      client.send({ type: "probe", x, y });
      return (await client.next<{ editable: boolean }>("probe", after)).editable;
    };
    expect(await probe(30, 30)).toBe(true);
    expect(await probe(30, 90)).toBe(false);
    expect(await probe(40, 155)).toBe(true);
    expect(await probe(40, 210)).toBe(false);
    expect(await probe(30, 270)).toBe(false);
    expect(await probe(25, 333)).toBe(true);
    await client.close();
  }, hostTimeout(90_000));

  it("shows the page's cursor, and sends what the page copied to the person's clipboard", async () => {
    await opened("/form-copy", FORM);
    const client = await connect("width=1280&height=800&maxWidth=2560&maxHeight=1600");
    await takeControl(client);
    client.send({ type: "mouse", action: "move", x: 35, y: 168, button: "none", buttons: 0, clickCount: 0, modifiers: 0 });
    expect(await client.next("cursor")).toEqual({ type: "cursor", shape: "pointer" });
    client.send({ type: "mouse", action: "down", x: 25, y: 228, button: "left", buttons: 1, clickCount: 3, modifiers: 0 });
    client.send({ type: "mouse", action: "up", x: 25, y: 228, button: "left", buttons: 0, clickCount: 3, modifiers: 0 });
    client.send({ type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: COPY_MODIFIER });
    client.send({ type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: COPY_MODIFIER });
    const copied = await client.next<{ text: string }>("clipboard");
    expect(copied.text.trim()).toBe("copy these words");
    await client.close();
  }, hostTimeout(90_000));
  it("keeps the panel's socket through an idle close and starts nothing by itself; the person's wake or the bot's next call shows the browser again", async () => {
    await opened("/still", STILL);
    const client = await connect("width=1200&height=800&maxWidth=2400&maxHeight=1600");
    await until(() => client.frames.length, (count) => count > 0);
    const asleep = async () => {
      const after = client.messages.length;
      await sleep(60);
      expect(await real.service.closeIdle(50)).toContain(target.key);
      await client.next("asleep", after);
      await sleep(1_000);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      expect(real.service.profiles().find((profile) => profile.key === target.key)?.run).toBeNull();
    };
    const shown = async (wake: () => Promise<unknown>) => {
      const after = client.messages.length;
      const frames = client.frames.length;
      await wake();
      await client.next("awake", after);
      await until(() => client.frames.length, (count) => count > frames);
    };
    await asleep();
    await shown(async () => client.send({ type: "wake" }));
    await asleep();
    await shown(async () => {
      const result = await real.call(target, "agent_browser_get_url");
      expect(result.isError, real.text(result)).toBeUndefined();
    });
    await client.close();
  }, hostTimeout(90_000));
});
