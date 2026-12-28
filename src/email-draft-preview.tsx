// Dev-only gallery of a Gmail draft card, served at /email-draft-preview.html; not in the packaged app.
// ?state=live|sent|html|from|moved&skin=midnight|daylight&lang=de
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { EmailDraftCard } from "@/components/EmailDraftCard";
import { loadLocale } from "@/lib/i18n";
import { wearSkin, SKIN_IDS, type SkinId } from "@/lib/skins";
import type { Message } from "@/state/store";

import "./styles.css";

const params = new URLSearchParams(location.search);
const skin = params.get("skin") ?? "midnight";
wearSkin(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");
await loadLocale(params.get("lang") ?? "en");

// The gallery only shows the card; its buttons answer locally instead of reaching a server.
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!new URL(url, location.href).pathname.startsWith("/api/")) return realFetch(input, init);
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};

const state = params.get("state");
const sent = state === "sent", html = state === "html";
const draft: Message = {
  id: "email-draft",
  role: "bot",
  kind: "text",
  at: Date.now(),
  text: sent ? "Email sent: \"Launch timeline\" to ana@example.com." : "Draft saved in Gmail: \"Launch timeline\" to ana@example.com.",
  emailDraft: {
    app: "gmail",
    draftId: "r-123",
    botId: "bot-1",
    to: ["ana@example.com"],
    cc: ["cy@example.com"],
    bcc: [],
    subject: "Launch timeline",
    body: html
      ? "<p>Hi Ana,</p><p>Here is the launch timeline we discussed:</p><ul><li>Design freeze on the 8th</li><li>Copy review on the 10th</li><li>Release on the 14th</li></ul><p>Let me know if the dates still work for your team.</p>"
      : "Hi Ana,\n\nHere is the launch timeline we discussed:\n\n- Design freeze on the 8th\n- Copy review on the 10th\n- Release on the 14th\n\nLet me know if the dates still work for your team.",
    ...(html ? { html: true as const } : {}),
    ...(state === "from" ? { account: "ca_work", from: { account: "ca_work", name: "ana.maria@work.com", others: [{ account: "ca_home", name: "me@home.com" }] } } : {}),
    ...(state === "moved" ? { account: "ca_home", from: { account: "ca_home", name: "me@home.com", others: [{ account: "ca_work", name: "ana.maria@work.com" }], left: ["ana.maria@work.com"], copy: ["ana.maria@old.com"] } } : {}),
    ...(sent ? { sentAt: Date.now() } : {}),
  },
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <div className="flex min-h-dvh justify-center bg-app px-4 py-10 text-ink">
      <div className="w-full max-w-[640px]">
        <EmailDraftCard message={draft} threadId="preview-thread" />
      </div>
    </div>
  </StrictMode>,
);
