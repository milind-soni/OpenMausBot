import { randomUUID } from "node:crypto";

const teardown = ["did-start-navigation", "destroyed", "render-process-gone"];

function label(value) {
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error("Invalid speech destination");
  }
  return value;
}

function snapshot(server, id, threadId, data, direct) {
  if (data.paired !== undefined && data.paired !== true) throw new Error("Invalid pairing");
  if (data.onlyYou !== undefined && data.onlyYou !== true) throw new Error("Invalid audience");
  const connection = data.paired ? { paired: true } : {};
  const sole = data.onlyYou === true ? { onlyYou: true } : {};
  if (direct) {
    if (data.botId !== id || data.threadId !== threadId || !Array.isArray(data.people) ||
        typeof data.audience !== "string" || !/^[a-f0-9]{64}$/.test(data.audience)) throw new Error("Missing speech audience");
    const people = data.people.map(person => person.name
      ? label(person.name) + " (" + label(person.email) + ")" : label(person.email));
    const detail = { ...connection, ...sole, direct: true, server, room: label(data.name), threadId: data.title
      ? label(data.title) + " (" + label(threadId) + ")" : label(threadId), members: [], people };
    return { detail, audience: data.audience, key: JSON.stringify([detail, data.audience]) };
  }
  if (data.id !== id || data.threadId !== threadId || !Array.isArray(data.members) || !data.members.length ||
      !Array.isArray(data.people) || typeof data.audience !== "string" || !/^[a-f0-9]{64}$/.test(data.audience)) {
    throw new Error("Missing speech audience");
  }
  const members = data.members.map(member => {
    const linked = label(member.id).startsWith("link-");
    return linked ? label(member.name) + " (" + label(member.place) + ")" : label(member.name);
  });
  const people = data.people.map(person => person.name
    ? label(person.name) + " (" + label(person.email) + ")" : label(person.email));
  const detail = { ...connection, server, room: label(data.name), threadId: label(threadId), members, people };
  return { detail, audience: data.audience, key: JSON.stringify([data.meetingId, detail, data.audience, data.members.map(m => m.id)]) };
}

/** Main process only. The caller supplies the selected place's authenticated transport and native confirmation. */
export function createRoomSpeechConsent(options) {
  return createConsent(options, false);
}

/** Stable key for remembered Show and tell consent: changes if server, origin, pairing or readers change. */
function pointRememberKey(origin, detail) {
  return JSON.stringify([Boolean(detail.paired), origin, detail.server, detail.onlyYou === true, detail.members, detail.people]);
}

export function createPointConsent({ paired, signedIn, parent, dialog, t, stop, attempts = {}, remember }) {
  if (Boolean(paired) === Boolean(signedIn)) throw new Error("Expected one capture destination");
  const transport = paired ?? signedIn;
  const canRemember = (detail) => Boolean(remember) && (detail.onlyYou === true || detail.people.length > 0);
  const gate = createConsent({
    paired, signedIn, stop,
    fetch: (url, init) => transport.fetch(url, init),
    confirm: (detail, signal) => {
      const key = canRemember(detail) ? pointRememberKey(transport.origin, detail) : null;
      if (key && remember.has(key)) return true;
      return confirmDestination(dialog, parent, t, detail, signal, true, { allowServer: canRemember(detail) });
    },
    onAlways: remember ? (detail) => { if (canRemember(detail)) remember.add(pointRememberKey(transport.origin, detail)); } : undefined,
  }, true);

  // Main owns the draft and transport. No bytes or callbacks cross into the paired page.
  async function send(page, draft, { upload, submit } = transport) {
    const { botId, threadId, text, pointed, pictures, deliveryId } = structuredClone(draft);
    const previous = attempts.last;
    const attempt = deliveryId && previous?.deliveryId === deliveryId && previous.botId === botId && previous.threadId === threadId
      ? previous : { deliveryId, botId, threadId, captureId: randomUUID(), uploads: [] };
    attempts.last = attempt;
    const { captureId } = attempt;
    const grant = await gate.begin(page, botId, threadId, captureId);
    if (!grant) return false;
    try {
      const transfer = await grant.take();
      if (!transfer) return false;
      const { signal, audience, check } = transfer;
      const destination = { botId, threadId, captureId, audience };
      const attachments = [];
      for (const bytes of pictures) {
        if (attachments.length && !await check()) return false;
        if (signal.aborted) return false;
        const uploadId = attempt.uploads[attachments.length] ??= randomUUID();
        attachments.push(await upload(bytes, { ...destination, uploadId }, signal));
      }
      if (!await check() || signal.aborted) return false;
      await submit({ ...destination, text, pointed, attachments }, signal);
      return true;
    } finally {
      grant.stop();
    }
  }
  return { ...gate, send };
}

function createConsent({ fetch, paired, signedIn, confirm, onAlways, stop }, point) {
  let cancel;
  async function begin(page, id, threadId, callId, meetingId) {
    cancel?.();
    if (!callId && (typeof meetingId !== "string" || !/^meeting-[\w-]{1,80}$/.test(meetingId))) return null;
    if (point && (typeof callId !== "string" || !/^[\w-]{16,80}$/.test(callId))) return null;
    const connection = (paired ?? signedIn)?.signal;
    if ((paired || point) && (!connection || connection.aborted)) return null;
    const controller = new AbortController();
    const { signal } = controller;
    let approved = false;
    function close() {
      if (signal.aborted) return;
      if (cancel === close) cancel = undefined;
      for (const event of teardown) page.off(event, close);
      connection?.removeEventListener("abort", close);
      controller.abort();
      if (approved) stop?.();
    }
    cancel = close;
    connection?.addEventListener("abort", close, { once: true });
    for (const event of teardown) page.on(event, close);
    try {
      const url = page.getURL();
      const { protocol, origin } = new URL(url);
      const validOrigin = paired ? origin === paired.origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) : protocol === "https:";
      if (signedIn && (page !== signedIn.page || origin !== signedIn.origin || protocol !== "https:")) throw new Error("Invalid capture origin");
      if (!validOrigin || typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error("Invalid server");
      const current = () => !signal.aborted && !page.isDestroyed() && page.getURL() === url;
      const endpoint = origin + (callId ? "/api/bots/" : "/api/groups/") + id + (point ? "/point-destination" : "/speech");
      const payload = point ? { threadId, captureId: callId } : callId ? { threadId, callId } : { threadId, meetingId };
      async function read() {
        if (!current()) throw new Error("Call ended");
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
          signal, redirect: "error", cache: "no-store" });
        if (response.status !== 200 || response.redirected) throw new Error("Unavailable audience");
        const data = await response.json();
        if (!callId && data.meetingId !== meetingId) throw new Error("Meeting changed");
        if (signedIn && data.paired !== undefined) throw new Error("Unexpected pairing");
        if (paired && data.paired !== true) throw new Error("Unconfirmed pairing");
        return snapshot(paired?.server ?? origin, id, threadId, data, Boolean(callId));
      }
      const original = await read();
      async function check() {
        try {
          if ((await read()).key === original.key && current()) return true;
        } catch {
          // A lost connection invalidates consent just like a changed audience.
        }
        close();
        return false;
      }
      const decision = current() ? await confirm(original.detail, signal) : false;
      if ((decision !== true && decision !== "always") || !await check()) {
        close();
        return null;
      }
      if (!current()) {
        close();
        return null;
      }
      if (decision === "always") onAlways?.(original.detail);
      approved = true;
      if (point) {
        let taken = false;
        return {
          stop: close,
          async take() {
            if (taken) return null;
            taken = true;
            if (!await check() || !current()) return null;
            return { captureId: callId, threadId, botId: id, audience: original.audience, check, signal };
          },
        };
      }
      return { check, current, stop: close, signal, endpoint, threadId, callId, meetingId, audience: original.audience };
    } catch {
      close();
      return null;
    }
  }
  return { begin, stop: () => cancel?.() };
}

export function confirmRoomSpeech(dialog, parent, t, destination, signal) {
  return confirmDestination(dialog, parent, t, destination, signal, false);
}

function readerLines(t, { members, people, onlyYou }) {
  const names = [...members, ...people];
  if (names.length) return names.map(name => "• " + name);
  return [onlyYou === true ? "• " + t("native.directSpeech.onlyYou") : t("native.directSpeech.readersUnknown")];
}

async function confirmDestination(dialog, parent, t, destination, signal, point, { allowServer = false } = {}) {
  if (signal.aborted || !parent || parent.isDestroyed?.()) return false;
  const { server, room, threadId } = destination;
  const ask = point ? "native.pointConsent.ask" : destination.direct ? "native.directSpeech.ask" : "native.roomSpeech.ask";
  const where = point
    ? (destination.paired ? "native.pointConsent.destination" : "native.pointConsent.signedInDestination")
    : destination.direct ? "native.directSpeech.destination" : "native.roomSpeech.destination";
  const detail = [
    ...(destination.paired && !point ? [t("native.roomSpeech.paired")] : []),
    t(where, { server, room, threadId }),
    ...readerLines(t, destination),
  ].join("\n");
  const buttons = [
    t("native.common.cancel"),
    t(point ? "native.pointConsent.allow" : "native.roomSpeech.allow"),
    ...(point && allowServer ? [t("native.pointConsent.allowServer")] : []),
  ];
  const { response } = await dialog.showMessageBox(parent, {
    type: "question", message: t(ask), detail, signal,
    buttons,
    defaultId: 0, cancelId: 0,
  });
  if (signal.aborted) return false;
  if (point && allowServer && response === 2) return "always";
  return response === 1;
}

export function createQuickAskConsent({ page, paired, signedIn, fetch, approve, dialog, parent, t }) {
  if (Boolean(paired) === Boolean(signedIn)) throw new Error("Expected one Quick asks destination");
  return async ({ chat: { botId, threadId }, text, sendId, signal }) => {
    if (signal.aborted || !text.trim() || !threadId || !botId || !sendId || !(paired ?? signedIn).signal) return false;
    const gate = createRoomSpeechConsent({
      paired, signedIn, fetch,
      async confirm(destination, active) {
        if (active.aborted || !parent || parent.isDestroyed?.()) return false;
        const { server, room, threadId } = destination;
        const detail = [
          t("native.directSpeech.destination", { server, room, threadId }),
          ...readerLines(t, destination),
          "", t("native.quickAsk.transcript"), text,
        ].join("\n");
        const { response } = await dialog.showMessageBox(parent, {
          type: "question", message: t("native.quickAsk.confirm"), detail, signal: active,
          buttons: [t("native.common.cancel"), t("native.quickAsk.send")], defaultId: 0, cancelId: 0,
        });
        return response === 1 && !active.aborted;
      },
    });
    signal.addEventListener("abort", gate.stop, { once: true });
    try {
      const call = await gate.begin(page, botId, threadId, randomUUID());
      if (!call?.current() || signal.aborted) return false;
      const grant = approve && await approve(call, { text, sendId });
      if (approve && (!grant || !await call.check() || !call.current())) return false;
      const response = await fetch(call.endpoint, {
        method: "POST", redirect: "error", signal: call.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, callId: call.callId, audience: call.audience, grant, text, sendId }),
      });
      if (response.status !== 202 || response.redirected || (await response.json()).unconfirmed !== false) {
        throw new Error("Quick ask was not confirmed");
      }
      return call.current();
    } finally {
      signal.removeEventListener("abort", gate.stop);
      gate.stop();
    }
  };
}
