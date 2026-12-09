// Part 5 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSse } from "./testing/sse.ts";
import { FILE_MAX_BYTES, IMAGE_MAX_BYTES } from "./attachments.ts";
import { BASE, api, drainSharedServer, fakeClaudeDump, home, imagePromptText, readJsonFileWhenReady, releaseTurn, uploadAvatar, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("stores the fleet order: a partial, stable reorder every client reads back", async () => {
    // POST /api/bots puts the newest bot first, so the four read [fourth, third, second, first].
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const third = (await api("POST", "/api/bots")).body.bot;
    const fourth = (await api("POST", "/api/bots")).body.bot;
    const mine = new Set([first.id, second.id, third.id, fourth.id]);
    const ours = (ids: string[]) => ids.filter((id) => mine.has(id));
    const listed = async () => ours((await api("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id));
    try {
      expect(await listed()).toEqual([fourth.id, third.id, second.id, first.id]);

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const full = await api("PUT", "/api/bots/order", { botIds: [first.id, second.id, third.id, fourth.id] });
        expect(full.status).toBe(200);
        expect(ours(full.body.botIds)).toEqual([first.id, second.id, third.id, fourth.id]);
        expect(full.body.botIds).toEqual((await api("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id));
        const frame = await stream.until((candidate) => candidate.kind === "bots.order");
        expect(frame.botIds).toEqual(full.body.botIds);
      } finally {
        stream.close();
      }

      // Listing two bots moves only those two, into the positions they already share.
      const partial = await api("PUT", "/api/bots/order", { botIds: [fourth.id, second.id] });
      expect(partial.status).toBe(200);
      expect(ours(partial.body.botIds)).toEqual([first.id, fourth.id, third.id, second.id]);
      expect(await listed()).toEqual([first.id, fourth.id, third.id, second.id]);

      expect(await api("PUT", "/api/bots/order", { botIds: [first.id, first.id] })).toMatchObject({ status: 400, body: { error: "botIds must be a non-empty array of distinct bot ids" } });
      expect(await api("PUT", "/api/bots/order", { botIds: [] })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: "nope" })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: [first.id], extra: true })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: [first.id, "bot-nope"] })).toMatchObject({ status: 400, body: { error: "unknown bot: bot-nope" } });
      expect(await listed()).toEqual([first.id, fourth.id, third.id, second.id]);
    } finally {
      for (const bot of [first, second, third, fourth]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("stores the room order: a partial, stable reorder every client reads back", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = async (name: string) => (await api("POST", "/api/groups", { name, memberIds: [bot.id] })).body.group;
    const first = await room("Room one"), second = await room("Room two"), third = await room("Room three");
    const mine = new Set([first.id, second.id, third.id]);
    const listed = async () => ((await api("GET", "/api/bots?messages=0")).body.groups as { id: string }[]).map((group) => group.id).filter((id) => mine.has(id));
    try {
      const start = await listed();
      expect(start).toHaveLength(3);
      const wanted = [...start].reverse();

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const full = await api("PUT", "/api/groups/order", { groupIds: wanted });
        expect(full.status).toBe(200);
        expect(full.body.groupIds.filter((id: string) => mine.has(id))).toEqual(wanted);
        const frame = await stream.until((candidate) => candidate.kind === "groups.order");
        expect(frame.groupIds).toEqual(full.body.groupIds);
      } finally {
        stream.close();
      }
      expect(await listed()).toEqual(wanted);

      // Listing two rooms moves only those two, into the positions they already share.
      const partial = await api("PUT", "/api/groups/order", { groupIds: [wanted[2], wanted[0]] });
      expect(partial.status).toBe(200);
      expect(await listed()).toEqual([wanted[2], wanted[1], wanted[0]]);

      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id, first.id] })).toMatchObject({ status: 400, body: { error: "groupIds must be a non-empty array of distinct room ids" } });
      expect(await api("PUT", "/api/groups/order", { groupIds: [] })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: "nope" })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id], extra: true })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id, "room-nope"] })).toMatchObject({ status: 400, body: { error: "unknown room: room-nope" } });
      expect(await listed()).toEqual([wanted[2], wanted[1], wanted[0]]);
    } finally {
      for (const group of [first, second, third]) await api("DELETE", `/api/groups/${group.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("words a new bot's refused department access by key, keeping its English", async () => {
    expect(await api("POST", "/api/bots", { settings: { managedSections: ["Nowhere"] } })).toEqual({ status: 400,
      body: { error: "Only a Chief may manage existing additional departments", errorKey: "serverError.department.chiefOnlyExtra" } });
    expect(await api("POST", "/api/bots", { settings: { chiefOfStaff: true, managedSections: [""] } })).toEqual({ status: 400,
      body: { error: "Confirm additional department access (acknowledgePeerScope)", errorKey: "serverError.department.confirmExtra" } });
  });

  it("gives a Chief in charge of every department each new one, live, and nothing to a Chief in charge of only some", async () => {
    const whole = (await api("POST", "/api/bots")).body.bot;
    const partial = (await api("POST", "/api/bots")).body.bot;
    const made: string[] = [];
    const department = async (name: string) => {
      made.push(name);
      expect((await api("POST", "/api/sidebar-sections", { name, botIds: [] })).status).toBe(200);
    };
    const managed = async (id: string) => ((await api("GET", "/api/bots?messages=0")).body.bots
      .find((entry: { id: string }) => entry.id === id).managedSections ?? []) as string[];
    try {
      await department("Whole fixture");
      await department("Partial fixture");
      for (const [bot, section] of [[whole, "Whole fixture"], [partial, "Partial fixture"]] as const) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { section })).status).toBe(200);
      }
      const others = ((await api("GET", "/api/sidebar-sections")).body.sections as string[]).filter((name) => name !== "Whole fixture");
      expect((await api("PATCH", `/api/bots/${whole.id}`, { chiefOfStaff: true, managedSections: ["", ...others], acknowledgePeerScope: true })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${partial.id}`, { chiefOfStaff: true, managedSections: [""], acknowledgePeerScope: true })).status).toBe(200);

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        await department("New fixture A");
        const frame = await stream.until((candidate) => candidate.kind === "bot" && candidate.bot?.id === whole.id &&
          Boolean(candidate.bot.managedSections?.includes("New fixture A")));
        expect(frame.bot.chiefOfStaff).toBe(true);
      } finally {
        stream.close();
      }
      expect(await managed(whole.id)).toEqual(["", ...others, "New fixture A"]);
      expect(await managed(partial.id)).toEqual([""]);

      // The owner can still untick it, and a Chief no longer in charge of every department gets no new one.
      expect((await api("PATCH", `/api/bots/${whole.id}`, { managedSections: ["", ...others] })).status).toBe(200);
      await department("New fixture B");
      expect(await managed(whole.id)).toEqual(["", ...others]);
      expect(await managed(partial.id)).toEqual([""]);
    } finally {
      for (const bot of [whole, partial]) await api("DELETE", `/api/bots/${bot.id}`);
      for (const name of made) await api("DELETE", `/api/sidebar-sections?section=${encodeURIComponent(name)}`);
    }
  });

  it("stores the department order: a partial, stable reorder every client reads back and is sent live", async () => {
    const made = ["Order fixture A", "Order fixture B", "Order fixture C"];
    const mine = (names: string[]) => names.filter((name) => made.includes(name));
    const listed = async () => mine((await api("GET", "/api/sidebar-sections")).body.sections);
    try {
      for (const name of made) expect((await api("POST", "/api/sidebar-sections", { name, botIds: [] })).status).toBe(200);
      expect(await listed()).toEqual(made);

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const moved = await api("PUT", "/api/sidebar-sections/order", { sections: ["Order fixture C", "Order fixture A"] });
        expect(moved.status).toBe(200);
        expect(mine(moved.body.sections)).toEqual(["Order fixture C", "Order fixture B", "Order fixture A"]);
        const frame = await stream.until((candidate) => candidate.kind === "sections" && mine(candidate.sections ?? [])[0] === "Order fixture C");
        expect(frame.sections).toEqual(moved.body.sections);
      } finally {
        stream.close();
      }
      expect(await listed()).toEqual(["Order fixture C", "Order fixture B", "Order fixture A"]);
      // A late device's first offer of its old order does not undo the order someone set.
      const offered = await api("PUT", "/api/sidebar-sections/order", { sections: ["Order fixture A", "Order fixture C"], first: true });
      expect(offered.status).toBe(200);
      expect(mine(offered.body.sections)).toEqual(["Order fixture C", "Order fixture B", "Order fixture A"]);

      const invalid = { status: 400, body: { error: "sections must be a non-empty array of distinct department names" } };
      expect(await api("PUT", "/api/sidebar-sections/order", { sections: ["Order fixture A", "Order fixture A"] })).toMatchObject(invalid);
      expect(await api("PUT", "/api/sidebar-sections/order", { sections: [] })).toMatchObject(invalid);
      expect(await api("PUT", "/api/sidebar-sections/order", { sections: ["Order fixture A"], extra: true })).toMatchObject(invalid);
      expect(await api("PUT", "/api/sidebar-sections/order", { sections: ["Order fixture A", "Nowhere"] }))
        .toMatchObject({ status: 400, body: { error: "unknown department: Nowhere" } });
      expect(await listed()).toEqual(["Order fixture C", "Order fixture B", "Order fixture A"]);
    } finally {
      for (const name of made) await api("DELETE", `/api/sidebar-sections?section=${encodeURIComponent(name)}`);
    }
  });

  it("rejects a sidebar section Chief collision without changing any bot", async () => {
    const incumbent = (await api("POST", "/api/bots")).body.bot;
    const incoming = (await api("POST", "/api/bots")).body.bot;
    const teammate = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${incumbent.id}`, { section: "Launch", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${incoming.id}`, { section: "Research", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${teammate.id}`, { section: "Personal" });

      const response = await api("POST", "/api/sidebar-sections", {
        name: "Launch",
        botIds: [incoming.id, teammate.id],
      });
      expect(response).toEqual({
        status: 409,
        body: {
          error: "A department can have only one Chief of Staff. Choose one Chief or use a department without one.",
          errorKey: "serverError.department.oneChief",
        },
      });

      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === incumbent.id))
        .toMatchObject({ section: "Launch", chiefOfStaff: true });
      expect(bots.find((bot: { id: string }) => bot.id === incoming.id))
        .toMatchObject({ section: "Research", chiefOfStaff: true });
      expect(bots.find((bot: { id: string }) => bot.id === teammate.id))
        .toMatchObject({ section: "Personal" });
      expect(Boolean(bots.find((bot: { id: string }) => bot.id === teammate.id)?.chiefOfStaff))
        .toBe(false);
    } finally {
      for (const bot of [incumbent, incoming, teammate]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects malformed or unavailable sidebar section targets without partially filing bots", async () => {
    const visible = (await api("POST", "/api/bots")).body.bot;
    const hidden = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${visible.id}`, { section: "Original" });
      await api("PATCH", `/api/bots/${hidden.id}`, { hidden: true, chiefOfStaff: false });

      for (const body of [
        { name: "S".repeat(61), botIds: [visible.id] },
        { name: "", botIds: [] },
        { name: "Work", botIds: ["not/an/id"] },
        { name: "Work", botIds: [visible.id], extra: true },
      ]) {
        expect((await api("POST", "/api/sidebar-sections", body)).status).toBe(400);
      }
      expect((await api("POST", "/api/sidebar-sections", {
        name: "Work",
        botIds: [visible.id, "missing"],
      })).status).toBe(404);
      expect((await api("POST", "/api/sidebar-sections", {
        name: "Work",
        botIds: [visible.id, hidden.id],
      })).status).toBe(404);

      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === visible.id)?.section).toBe("Original");
    } finally {
      await api("DELETE", `/api/bots/${visible.id}`);
      await api("DELETE", `/api/bots/${hidden.id}`);
    }
  });

  it("explains when archived room members cannot respond", async () => {
    const archived = (await api("POST", "/api/bots")).body.bot;
    const active = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Archived member feedback",
      memberIds: [archived.id, active.id],
    })).body.group;

    try {
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      const archivedBot = await api("PATCH", `/api/bots/${archived.id}`, {
        name: "Quill",
        hidden: true,
        chiefOfStaff: false,
      });
      expect(archivedBot.status).toBe(200);
      await api("PATCH", `/api/bots/${active.id}`, {
        name: "Atlas",
        modelSelection: { instanceId: "ghost", model: "ghost-1" },
      });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill take this" })).status).toBe(202);
      let state = (await api("GET", "/api/bots?messages=20")).body;
      let messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "Quill is archived and can't respond — restore it or mention an active room member.",
          ok: false,
        },
      });

      const archivedError = "Quill is archived and can't respond — restore it or mention an active room member.";
      const beforeMixedMention = messages.filter((message: { tool?: { name?: string } }) =>
        message.tool?.name === archivedError
      ).length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill and @Atlas take this" });
      await expect.poll(async () => {
        state = (await api("GET", "/api/bots?messages=20")).body;
        messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
        return {
          archivedErrors: messages.filter((message: { tool?: { name?: string } }) =>
            message.tool?.name === archivedError
          ).length,
          activeDispatched: messages.some((message: { tool?: { name?: string } }) =>
            message.tool?.name === "error: Atlas's model is unavailable"
          ),
        };
      }).toEqual({ archivedErrors: beforeMixedMention + 1, activeDispatched: true });

      await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "member", botId: archived.id },
      });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "use the default responder" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)?.tool).toEqual({ name: archivedError, ok: false });

      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      const beforeUnmentioned = messages.length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "no mention" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages).toHaveLength(beforeUnmentioned + 1);
      expect(messages.at(-1)).toMatchObject({ kind: "text", role: "user", text: "no mention" });

      await api("PATCH", `/api/bots/${active.id}`, { hidden: true });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "hello everyone" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "No active room members can respond — restore an archived bot or add an active member.",
          ok: false,
        },
      });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${archived.id}`);
      await api("DELETE", `/api/bots/${active.id}`);
    }
  });

  it("saves, serves, and guards image attachments", async () => {
    // a real 1x1 PNG so the bytes round-trip intact
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const wrongType = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not an image",
    });
    expect(wrongType.status).toBe(400);

    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(saved.status).toBe(201);
    const { path: savedPath, mime, bytes } = (await saved.json()) as { path: string; mime: string; bytes: number };
    expect(mime).toBe("image/png");
    expect(bytes).toBe(png.byteLength);
    expect(savedPath).toContain("attachments");

    const name = savedPath.split(/[\\/]/).pop();
    const served = await fetch(`${BASE}/api/attachments/${name}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);

    const traversal = await fetch(`${BASE}/api/attachments/..%2F..%2Fconfig.json`);
    expect(traversal.status).toBe(404);
    const unknown = await fetch(`${BASE}/api/attachments/00000000-0000-0000-0000-000000000000.png`);
    expect(unknown.status).toBe(404);

    const tooBig = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: Buffer.alloc(IMAGE_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);

    const uploadId = "11111111-1111-4111-8111-111111111111";
    const idempotent = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(idempotent.status).toBe(201);
    const idempotentResult = (await idempotent.json()) as { path: string };
    const retry = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(retry.status).toBe(201);
    expect((await retry.json() as { path: string }).path).toBe(idempotentResult.path);

    const conflictingRetry = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(conflictingRetry.status).toBe(409);

    const malformedId = await fetch(`${BASE}/api/attachments?uploadId=..%2Fescape`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(malformedId.status).toBe(400);
  });

  it("serves audio attachments with single-range 206s and keeps images full", async () => {
    // Seeded the way the voice-note route saves one, under a generated-style name.
    const audio = Buffer.from("0123456789abcdefghij");
    const audioName = "voice-note-range-fixture.mp3";
    mkdirSync(join(home, ".openmausbot", "attachments"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "attachments", audioName), audio);
    const size = audio.byteLength;

    const bounded = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=2-7" } });
    expect(bounded.status).toBe(206);
    expect(bounded.headers.get("content-type")).toBe("audio/mpeg");
    expect(bounded.headers.get("content-range")).toBe(`bytes 2-7/${size}`);
    expect(bounded.headers.get("content-length")).toBe("6");
    expect(Buffer.from(await bounded.arrayBuffer()).equals(audio.subarray(2, 8))).toBe(true);

    const openEnded = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=12-" } });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get("content-range")).toBe(`bytes 12-${size - 1}/${size}`);
    expect(Buffer.from(await openEnded.arrayBuffer()).equals(audio.subarray(12))).toBe(true);

    const suffix = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=-4" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
    expect(Buffer.from(await suffix.arrayBuffer()).equals(audio.subarray(size - 4))).toBe(true);

    const pastEof = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: `bytes=${size}-` } });
    expect(pastEof.status).toBe(416);
    expect(pastEof.headers.get("content-range")).toBe(`bytes */${size}`);

    for (const bad of ["bytes=0-1,3-4", "bytes=x-y", "chunks=0-9"]) {
      const ignored = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: bad } });
      expect(ignored.status).toBe(200);
      expect(Buffer.from(await ignored.arrayBuffer()).equals(audio)).toBe(true);
    }

    const plain = await fetch(`${BASE}/api/attachments/${audioName}`);
    expect(plain.status).toBe(200);
    expect(Buffer.from(await plain.arrayBuffer()).equals(audio)).toBe(true);

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    const imageName = ((await saved.json()) as { path: string }).path.split(/[\\/]/).pop()!;
    const imageWithRange = await fetch(`${BASE}/api/attachments/${imageName}`, { headers: { range: "bytes=0-4" } });
    expect(imageWithRange.status).toBe(200);
    expect(imageWithRange.headers.get("content-range")).toBeNull();
    expect(Buffer.from(await imageWithRange.arrayBuffer()).equals(png)).toBe(true);
  });


  it("keeps a channel image in its transcript while sending native pixels to the responder", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    let room: any;
    try {
      room = (await api("POST", "/api/groups", {
        name: "Native image room",
        memberIds: [bot.id],
        setup: {
          bulletin: "",
          defaultResponder: { kind: "member", botId: bot.id },
        },
      })).body.group;
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const uploaded = await fetch(`${BASE}/api/attachments`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(png),
      });
      expect(uploaded.status).toBe(201);
      const { path: imagePath } = await uploaded.json() as { path: string };
      const text = `Describe this image\n\n<attached-image path="${imagePath}" name="tiny.png" />`;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        prompt: { message: { content: Array<{ type: string; text?: string; source?: { data?: string } }> } };
      }>(fakeClaudeDump);
      expect(dump.prompt.message.content[0]).toMatchObject({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
      });
      expect(dump.prompt.message.content.at(-1)).toMatchObject({
        type: "text",
        text: expect.stringContaining("Describe this image"),
      });
      expect(JSON.stringify(dump.prompt)).not.toContain("attached-image");
      const channelMessage = imagePromptText(dump.prompt).split("\n").find((line) => line.startsWith("User: "));
      expect(channelMessage).toBeDefined();
      expect(JSON.parse(channelMessage!.slice("User: ".length))).toContain(`<attached-file path="${imagePath}" name="tiny.png" />`);

      const current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(current.messages.find((message: { role: string }) => message.role === "user")?.text)
        .toBe(text);
    } finally {
      if (room) await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      if (room) await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("sends an earlier image as native pixels again when an edit rewinds the chat", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const uploaded = await fetch(`${BASE}/api/attachments`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(png),
      });
      expect(uploaded.status).toBe(201);
      const { path: imagePath } = await uploaded.json() as { path: string };
      type Dump = { prompt: { message: { content: string | Array<{ type: string; text?: string; source?: { data?: string } }> } } };
      const imageBlocks = (dump: Dump) => {
        const { content } = dump.prompt.message;
        return typeof content === "string" ? [] : content.filter((part) => part.type === "image");
      };

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: `Describe this screenshot\n\n<attached-image path="${imagePath}" name="tiny.png" />`,
      })).status).toBe(202);
      expect(imageBlocks(await readJsonFileWhenReady<Dump>(fakeClaudeDump, 20_000))).toHaveLength(1);
      await releaseTurn(bot.id);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what colour is it" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      await releaseTurn(bot.id);
      const followUp = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { role: string; text?: string }) => message.role === "user" && message.text === "what colour is it");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages/${followUp.id}/edit`, { text: "what shape is it" })).status)
        .toBe(202);
      const rewound = await readJsonFileWhenReady<Dump>(fakeClaudeDump);
      expect(JSON.stringify(rewound.prompt)).toContain("Describe this screenshot");
      expect(imageBlocks(rewound)).toEqual([
        expect.objectContaining({ source: expect.objectContaining({ data: png.toString("base64") }) }),
      ]);
      expect(JSON.stringify(rewound.prompt)).not.toContain("attached-image");
      expect(imagePromptText(rewound.prompt)).toContain(`<attached-file path="${imagePath}" name="tiny.png" />`);
      await releaseTurn(bot.id);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("streams shared documents safely into the local attachments directory", async () => {
    const contents = Buffer.from("name,score\nAda,10\n");
    const saved = await fetch(`${BASE}/api/files?name=${encodeURIComponent("scores.exe")}`, {
      method: "POST",
      headers: { "content-type": "text/csv; charset=utf-8" },
      body: contents,
    });
    expect(saved.status).toBe(201);
    const result = (await saved.json()) as { path: string; name: string; mime: string; bytes: number };
    expect(result).toMatchObject({ name: "scores.csv", mime: "text/csv", bytes: contents.byteLength });
    expect(result.path).toMatch(/[\\/]attachments[\\/][0-9a-f-]+\.csv$/);
    expect(readFileSync(result.path).equals(contents)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dirname(result.path)).mode & 0o777).toBe(0o700);
      expect(statSync(result.path).mode & 0o777).toBe(0o600);
    }

    const archive = Buffer.from("archive");
    const zip = await fetch(`${BASE}/api/files?name=payload.zip`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: archive,
    });
    expect(zip.status).toBe(201);
    const zipResult = (await zip.json()) as { path: string; name: string; mime: string; bytes: number };
    expect(zipResult).toMatchObject({ name: "payload.zip", mime: "application/zip", bytes: archive.byteLength });
    expect(zipResult.path).toMatch(/\.zip$/);

    const binary = await fetch(`${BASE}/api/files?name=payload.exe`, {
      method: "POST",
      headers: { "content-type": "application/x-msdownload" },
      body: Buffer.from("binary"),
    });
    expect(binary.status).toBe(201);
    const binaryResult = await binary.json() as { path: string; name: string; mime: string };
    expect(binaryResult).toMatchObject({ name: "payload.exe", mime: "application/octet-stream" });
    expect(binaryResult.path).toMatch(/[\\/]attachments[\\/][0-9a-f-]+\.bin$/);
    const served = await fetch(`${BASE}/api/attachments/${binaryResult.path.split(/[\\/]/).at(-1)}`);
    expect(served.status).toBe(404);

    const missingName = await fetch(`${BASE}/api/files`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("hello"),
    });
    expect(missingName.status).toBe(400);

    for (const name of ["..%2F..%2Fsecret.txt", "..%5C..%5Csecret.txt", "..%252F..%252Fsecret.txt"]) {
      const traversal = await fetch(`${BASE}/api/files?name=${name}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: Buffer.from("hello"),
      });
      expect(traversal.status, name).toBe(400);
    }

    const empty = await fetch(`${BASE}/api/files?name=empty.pdf`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: Buffer.alloc(0),
    });
    expect(empty.status).toBe(400);

    const tooBig = await fetch(`${BASE}/api/files?name=large.pdf`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: Buffer.alloc(FILE_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);

    const uploadId = "22222222-2222-4222-8222-222222222222";
    const first = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("retry-safe"),
    });
    expect(first.status).toBe(201);
    const firstResult = (await first.json()) as { path: string };
    const retry = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("retry-safe"),
    });
    expect(retry.status).toBe(201);
    expect((await retry.json() as { path: string }).path).toBe(firstResult.path);

    const conflictingRetry = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("different"),
    });
    expect(conflictingRetry.status).toBe(409);

    const malformedId = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=not-a-uuid`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("hello"),
    });
    expect(malformedId.status).toBe(400);
  });

  it("persists only app-owned bot avatars and supported crop shapes", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar("image/webp");

    const saved = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl, avatarCrop: "rounded" });
    expect(saved.status).toBe(200);
    expect(saved.body.bot).toMatchObject({ avatarUrl, avatarCrop: "rounded" });

    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "https://tracker.example/avatar.png",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { avatarCrop: "hexagon" })).status).toBe(400);

    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl: null, avatarCrop: "mascot" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.avatarUrl).toBeNull();
    expect(cleared.body.bot.avatarCrop).toBe("mascot");
  });

  it("limits paired profile writes to validated profile fields and broadcasts the result", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const saved = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.bot).toMatchObject({
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      const frame = await stream.until(
        (candidate) => candidate.kind === "bot" && candidate.bot?.id === bot.id,
      );
      expect(frame.bot).toMatchObject({ id: bot.id, avatarUrl, avatarCrop: "circle" });

      for (const invalid of [
        { color: "red" },
        { avatarUrl: "https://tracker.example/avatar.png" },
        { avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png" },
        { avatarCrop: "hexagon" },
        { name: 42 },
        { notifications: "yes" },
        { voice: null },
        { speakReplies: 1 },
      ]) {
        expect((await api("PATCH", `/api/bots/${bot.id}/profile`, invalid)).status).toBe(400);
      }

      const cleared = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.bot).toMatchObject({
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
    } finally {
      stream.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("starts new bots with the workspace's new-bot effort unless they choose their own", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    expect(claude.capabilities.effortLevels).toEqual(expect.arrayContaining(["low", "high"]));
    const selection = { instanceId: claude.instanceId, model: claude.models.default };
    const created: string[] = [];
    try {
      const saved = await api("PATCH", "/api/config", { newBots: { effort: "high" } });
      expect(saved.status).toBe(200);
      expect(saved.body.newBots).toEqual({ effort: "high" });
      expect((await api("GET", "/api/config")).body.newBots).toEqual({ effort: "high" });
      const defaulted = (await api("POST", "/api/bots", { modelSelection: selection })).body.bot;
      const chosen = (await api("POST", "/api/bots", { modelSelection: { ...selection, effort: "low" } })).body.bot;
      created.push(defaulted.id, chosen.id);
      expect(defaulted.modelSelection).toEqual({ ...selection, effort: "high" });
      expect(chosen.modelSelection).toEqual({ ...selection, effort: "low" });
      const thread = await api("POST", `/api/bots/${defaulted.id}/tasks`, { title: "Next" });
      expect(thread.body.task.modelSelection).toEqual({ ...selection, effort: "high" });

      expect((await api("PATCH", "/api/config", { newBots: { effort: null } })).body.newBots).toEqual({});
      const plain = (await api("POST", "/api/bots", { modelSelection: selection })).body.bot;
      created.push(plain.id);
      expect(plain.modelSelection).toEqual(selection);
    } finally {
      await api("PATCH", "/api/config", { newBots: { effort: null } });
      for (const id of created) await api("DELETE", `/api/bots/${id}`);
    }
  });

  it("updates a paired bot's model, persists it, broadcasts it, and clears effort", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    expect(claude).toMatchObject({
      snapshot: { state: "available" },
      capabilities: { effortLevels: expect.arrayContaining(["high"]) },
    });
    const selection = { instanceId: claude.instanceId, model: claude.models.default };
    const bot = (await api("POST", "/api/bots", {
      modelSelection: selection,
      requireAvailableModel: true,
    })).body.bot;
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const saved = await api("PATCH", `/api/bots/${bot.id}/model`, {
        ...selection,
        effort: "high",
      });
      expect(saved.status).toBe(200);
      expect(saved.body.bot.modelSelection).toEqual({ ...selection, effort: "high" });
      expect(saved.body.bot).not.toHaveProperty("resumeCursors");

      const setFrame = await stream.until(
        (frame) => frame.kind === "bot" &&
          frame.bot?.id === bot.id &&
          frame.bot?.modelSelection?.effort === "high",
      );
      expect(setFrame.bot.modelSelection).toEqual({ ...selection, effort: "high" });
      const afterSet = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(afterSet.modelSelection).toEqual({ ...selection, effort: "high" });

      const cleared = await api("PATCH", `/api/bots/${bot.id}/model`, selection);
      expect(cleared.status).toBe(200);
      expect(cleared.body.bot.modelSelection).toEqual(selection);
      const clearFrame = await stream.until(
        (frame) => frame.kind === "bot" &&
          frame.bot?.id === bot.id &&
          frame.bot?.modelSelection?.model === selection.model &&
          frame.bot?.modelSelection?.effort === undefined,
      );
      expect(clearFrame.bot.modelSelection).toEqual(selection);
      const afterClear = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(afterClear.modelSelection).toEqual(selection);
    } finally {
      stream.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps paired model writes inside the live catalog and exact request shape", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    const selection = { instanceId: claude.instanceId, model: claude.models.default };
    const bot = (await api("POST", "/api/bots", {
      modelSelection: selection,
      requireAvailableModel: true,
    })).body.bot;
    try {
      const cases: Array<{ body: unknown; error: RegExp }> = [
        { body: { instanceId: "missing", model: "anything" }, error: /instance .* unavailable/i },
        { body: { ...selection, model: `${selection.model}-not-offered` }, error: /not offered/i },
        { body: { ...selection, effort: "turbo" }, error: /not recognized/i },
        { body: { ...selection, effort: "none" }, error: /not offered/i },
        { body: { instanceId: selection.instanceId }, error: /modelSelection\.model/i },
        { body: { ...selection, autoApprove: true }, error: /unsupported model field: autoApprove/i },
      ];
      for (const testCase of cases) {
        const rejected = await api("PATCH", `/api/bots/${bot.id}/model`, testCase.body);
        expect(rejected.status).toBe(400);
        expect(rejected.body.error).toMatch(testCase.error);
      }

      for (const raw of ["null", "[]"]) {
        const rejected = await fetch(`${BASE}/api/bots/${bot.id}/model`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: raw,
        });
        expect(rejected.status).toBe(400);
      }
      expect((await api("PATCH", "/api/bots/no-such-bot/model", selection)).status).toBe(404);

      const after = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(after.modelSelection).toEqual(selection);
      expect(after.autoApprove).toBe(bot.autoApprove);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});
