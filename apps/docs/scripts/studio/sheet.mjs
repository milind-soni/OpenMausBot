// node sheet.mjs out.png cols a.png b.png ... : one picture of many, with names
import { connect } from "./cdp.mjs"; import { readFileSync } from "node:fs"; import { basename } from "node:path";
const [out, cols, ...files] = process.argv.slice(2);
const p = await connect({ fresh: true }); await p.size(Number(process.env.W ?? 1800), 1000, { scale: 1 });
const html = `<body style="margin:12px;background:#888;font:600 15px system-ui"><div style="display:grid;gap:12px;grid-template-columns:repeat(${cols},1fr)">${files.map((f) => `<div><div style="padding:2px 0">${basename(f)}</div><img style="width:100%;display:block" src="data:image/png;base64,${readFileSync(f).toString("base64")}"></div>`).join("")}</div>`;
const { frameTree } = await p.send("Page.getFrameTree"); await p.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html }, 30000); await p.settle(500);
const h = await p.evaluate("document.documentElement.scrollHeight"); await p.size(Number(process.env.W ?? 1800), h, { scale: 1 }); await p.settle(200); await p.shot(out); await p.closeTab();
