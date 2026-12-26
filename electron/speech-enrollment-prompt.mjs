import { randomUUID } from "node:crypto";
import { pageOf } from "./place-page.mjs";

const page = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
body { font: 15px system-ui; margin: 24px; overflow-wrap: anywhere; color-scheme: light dark; background: Canvas; color: CanvasText }
h1 { font-size: 19px } p { white-space: pre-line } input,button { font: inherit; padding: 6px }
input { width: 95%; letter-spacing: 4px } footer { text-align: right; margin-top: 20px }
</style>
<h1></h1><p id="where"></p><label><span></span><br><br>
<input type="password" maxlength="8" inputmode="numeric" autocomplete="off"></label>
<footer><button id="cancel"></button> <button id="approve" disabled></button></footer>`;

function collect(words) {
  return new Promise(resolve => {
    document.querySelector("h1").textContent = words.title;
    document.querySelector("#where").textContent = words.where;
    document.querySelector("span").textContent = words.instructions;
    const field = document.querySelector("input");
    const approve = document.querySelector("#approve");
    const cancel = document.querySelector("#cancel");
    approve.textContent = words.approve;
    cancel.textContent = words.cancel;
    if (words.emailInput) {
      field.type = "email";
      field.inputMode = "email";
      field.maxLength = 254;
      field.required = true;
    } else if (words.emailCode) {
      field.removeAttribute("maxlength");
    }
    field.oninput = () => {
      if (words.emailCode && /\s/.test(field.value)) field.value = field.value.replace(/\s/g, "");
      approve.disabled = words.emailInput ? !field.validity.valid : !/^\d{8}$/.test(field.value);
    };
    cancel.onclick = () => resolve(null);
    approve.onclick = () => resolve(field.value);
    document.onkeydown = event => { if (event.key === "Escape") resolve(null); };
    field.focus();
  });
}

export async function promptMacApproval({ BrowserWindow, parent, t }, { server, match, signal, step, email }) {
  if (signal.aborted || !parent || parent.isDestroyed()) return null;
  const words = step ? {
    title: t("native.trustMac.title"), where: server, emailInput: step === "email", emailCode: step === "code",
    instructions: step === "email" ? t("cloudBuy.signIn.email") : t("cloudBuy.signIn.codeLabel", { email }),
    approve: step === "email" ? t("cloudBuy.signIn.send") : t("native.common.ok"), cancel: t("native.common.cancel"),
  } : {
    title: t("native.trustMac.title"), where: server + "\n" + match,
    instructions: t("native.trustMac.instructions"), approve: t("native.trustMac.approve"), cancel: t("native.common.cancel"),
  };
  const win = new BrowserWindow({
    parent, modal: true, show: false, title: words.title, width: 490, height: 400,
    webPreferences: { partition: "mac-approval-" + randomUUID(), sandbox: true, contextIsolation: true,
      nodeIntegration: false, devTools: false, spellcheck: false },
  });
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  signal.addEventListener("abort", close, { once: true });
  try {
    const view = pageOf(win);
    view.setWindowOpenHandler(() => ({ action: "deny" }));
    view.on("will-navigate", event => event.preventDefault());
    const closed = new Promise(resolve => win.once("closed", () => resolve(null)));
    await view.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page));
    if (signal.aborted || win.isDestroyed()) return null;
    const answer = view.executeJavaScript("(" + collect.toString() + ")(" + JSON.stringify(words) + ")");
    win.show();
    return await Promise.race([closed, answer]);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}
