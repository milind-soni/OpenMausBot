const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { writeFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");
const [url, directory, profile] = process.argv.slice(2);
app.setPath("userData", profile);
const until = async (fn) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 80)); }
  throw new Error("UI condition timed out");
};
app.whenReady().then(async () => {
  mkdirSync(directory, { recursive: true });
  const win = new BrowserWindow({ show: false, width: 1440, height: 900, webPreferences: { backgroundThrottling: false } });
  const run = code => win.webContents.executeJavaScript(code);
  const click = label => run(`(()=>{const button=[...document.querySelectorAll('button')].find(el => el.textContent.trim()===${JSON.stringify(label)} || el.getAttribute('aria-label')===${JSON.stringify(label)}); if(!button)throw Error('missing button');button.focus();button.click();return true})()`);
  const shot = async name => {
    const bounds = await run("(()=>{const r=document.querySelector('[data-point-popup]').getBoundingClientRect();return {x:0,y:0,width:Math.min(innerWidth,Math.ceil(r.width)+12),height:Math.min(innerHeight,Math.ceil(r.height)+12)}})()");
    writeFileSync(join(directory, name), (await win.webContents.capturePage(bounds)).toPNG());
  };
  const results = [];
  try {
    for (const skin of ["midnight", "daylight"]) {
      await win.loadURL(`${url}&skin=${skin}`);
      await until(() => run("Boolean(window.pointFixture && document.querySelector('[data-point-field]'))"));
      const crop = await run("window.pointFixture.capture()");
      assert.equal(crop.width, 440); assert.equal(crop.height, 370);
      assert.deepEqual(crop.region, { x: 160, y: 150, width: 440, height: 370 });
      assert.ok(crop.bytes < crop.originalBytes);
      await until(() => run("Boolean(document.querySelector('[data-point-thumb]'))"));
      for (const width of [1440, 390]) {
        win.setSize(width, 900);
        await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        await shot(`after-${skin}-${width}.png`);
        assert.equal(await run("document.documentElement.scrollWidth <= innerWidth"), true);
      }
      await click("Preview picture");
      await until(() => run("Boolean(document.querySelector('[data-point-preview]'))"));
      assert.equal(await run("document.activeElement.textContent.trim()"), "Done");
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      await until(() => run("!document.querySelector('[data-point-preview]')"));
      assert.equal(await run("document.activeElement.getAttribute('aria-label')"), "Preview picture");
      await click("Preview picture");
      await click("Around selection");
      await shot(`after-${skin}-crop.png`);
      await click("Done");
      await run(`(()=>{const field=document.querySelector('[data-point-field]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Describe this synthetic selection once');field.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
      await until(() => run("!document.querySelector('[data-point-send]').disabled"));
      await click("Send");
      await until(() => run("Boolean(document.querySelector('[data-point-line=bot]'))"));
      results.push(await run(`JSON.stringify({skin:document.documentElement.dataset.skin,reply:document.querySelector('[data-point-line=bot]').textContent,retained:window.pointFixture.retained.at(-1),overflow:document.documentElement.scrollWidth>innerWidth,crop:${JSON.stringify(crop)}})`));
      assert.deepEqual(JSON.parse(results.at(-1)).retained, []);
      await shot(`after-${skin}-reply.png`);
      await run("window.pointFixture.message({kind:'reset'})");
    }
    writeFileSync(join(directory, "results.json"), JSON.stringify(results.map(result => JSON.parse(result)), null, 2));
    console.log("Point UI smoke passed");
  } finally { win.destroy(); app.quit(); }
}).catch(error => { console.error(error); app.exit(1); });
