import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PointPopup } from "../../src/components/point/PointPopup";
import { pictureForUpload } from "../../src/lib/point-picture";
import { wearSkin } from "../../src/lib/skins";
import { setLocale } from "../../src/lib/i18n";
import type { PointCardBridge, PointCardMessage } from "../../shared/point-and-ask";
import "../../src/styles.css";

setLocale("en");
const botId = new URLSearchParams(location.search).get("bot");
if (botId) localStorage.setItem("openmausbot.pointBot.v1", botId);
wearSkin(new URLSearchParams(location.search).get("skin") ?? "midnight");
let listen: ((message: PointCardMessage) => void) | undefined;
let id = 0;
const retained: number[][] = [];
const bridge: PointCardBridge = {
  listen(callback) { listen = callback; return () => { if (listen === callback) listen = undefined; }; },
  close() { listen?.({ kind: "reset", value: undefined }); }, size() {}, mode() {}, drag() {}, look() {}, allowScreen() {}, dictate() {}, openInApp() {},
  retain(ids) { retained.push(ids); },
};
const capture = async () => {
  const next = ++id;
  listen?.({ kind: "capture", value: { id: next, app: "Fixture Notes", icon: null, pick: { kind: "screen", what: "spot", app: { name: "Fixture Notes" }, display: { width: 1440, height: 900 }, point: { x: 360, y: 350 }, element: { role: "AXButton", title: "Review card", rect: { x: 260, y: 250, width: 240, height: 170 } } } } });
  const canvas = document.createElement("canvas"); canvas.width = 1440; canvas.height = 900;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#e8edf2"; ctx.fillRect(0, 0, 1440, 900);
  ctx.fillStyle = "#ffffff"; ctx.fillRect(260, 250, 240, 170);
  ctx.fillStyle = "#184c50"; ctx.font = "24px sans-serif"; ctx.fillText("Review card", 285, 310);
  ctx.fillText("Synthetic picture", 285, 360);
  ctx.fillText("Outside selection", 950, 100);
  const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), "image/jpeg", 0.8));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  listen?.({ kind: "picture", value: { id: next, bytes, width: 1440, height: 900 } });
  const cropped = await pictureForUpload({ id: next, app: null, wholeScreen: false, picture: { bytes, url: "", width: 1440, height: 900 }, pick: { kind: "screen", what: "spot", display: { width: 1440, height: 900 }, point: { x: 360, y: 350 }, element: { rect: { x: 260, y: 250, width: 240, height: 170 } } } });
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(cropped!.bytes)], { type: "image/jpeg" }));
  const measured = { width: bitmap.width, height: bitmap.height, region: cropped!.region, bytes: cropped!.bytes.length, originalBytes: bytes.length };
  bitmap.close();
  return measured;
};
Object.assign(window, { pointFixture: { capture, retained, message: (message: PointCardMessage) => listen?.(message), skin: wearSkin } });
createRoot(document.getElementById("root")!).render(<StrictMode><PointPopup bridge={bridge} /></StrictMode>);
