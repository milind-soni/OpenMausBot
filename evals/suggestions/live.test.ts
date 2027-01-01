import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dueAtOf } from "../../server/bot-suggestions/pace.ts";
import type { SuggestionKind } from "../../server/bot-suggestions/types.ts";
import { loadCases } from "./cases.ts";
import { askedOf, changedSince, reportText, rowLine, runCases, totalLines, type Generate, type LiveRow } from "./live.ts";
import { says, scoreCase, type SuggestionCase } from "./score.ts";

/** An answer written by hand: a good one where the case should speak, a tempting wrong one where it should not. */
interface Scripted { kind?: SuggestionKind; due?: string; clash?: boolean; about: string; quotes: string[]; offer: string; prepared: string; summary?: string }
const cases = loadCases();
const scripted = JSON.parse(readFileSync(new URL("./scripted.json", import.meta.url), "utf8")) as Record<string, Scripted>;
const speaking = cases.filter((item) => item.speak);
const silent = cases.filter((item) => !item.speak);
const byId = (id: string) => cases.find((item) => item.id === id)!;

const NOTHING = '{"find": null, "dated": []}';
/** Each quote with the number the look's own prompt gave its chat. */
function quotesIn(prompt: string, quotes: string[]) {
  const chats = prompt.split(/^Chat (\d+), with .*$/m).slice(1);
  return quotes.map((text) => {
    const at = chats.findIndex((chat, i) => i % 2 === 1 && chat.includes(text));
    if (at < 0) throw new Error(`the look was not shown: ${text}`);
    return { chat: Number(chats[at - 1]), text };
  });
}
/** A model that answers as scripted; `write` changes its card. */
const model = (script: Scripted, write: (draft: { offer: string; prepared: string; summary: string }) => object = (draft) => draft): Generate => async (prompt, { step }) => {
  const { kind, due, clash = false, about, offer, prepared } = script;
  if (step === "write") return { text: JSON.stringify(write({ offer, prepared, summary: script.summary ?? about })) };
  const quotes = quotesIn(prompt, script.quotes);
  return { text: JSON.stringify(due ? { find: null, dated: [{ what: about, due, clash, quotes }] } : { find: { kind, reason: about, quotes }, dated: [] }) };
};
const play = async (testCase: SuggestionCase, generate: Generate) => (await runCases([testCase], generate)).rows[0]!;
/** Good answers for a whole set: a card where one is due, silence where it is not. */
const good: Generate = async (prompt, options) => {
  const item = cases.find((one) => scripted[one.id]!.quotes.every((quote) => prompt.includes(quote)))!;
  if (item.keeps && options.step === "write") return { text: '{"nothing": true}' };
  return item.speak || item.keeps ? model(scripted[item.id]!)(prompt, options) : { text: NOTHING };
};
/** What a look was given: the bytes of its lines, and who its chats belong to, newest first. */
function material(prompt: string, own: SuggestionCase) {
  const chats = prompt.split(/^Chat \d+, with .*$/m).slice(1).map((chat) => [...chat.matchAll(/^\d\d:\d\d (?:Person|Bot|Routine result): (.*)$/gm)].map((line) => line[1]!));
  const first = new Set(own.chats.flatMap((chat) => chat.lines.map((line) => line.person ?? line.routine ?? "")).filter(Boolean).map((text) => text.slice(0, 40)));
  return { bytes: chats.flat().reduce((sum, line) => sum + Buffer.byteLength(line), 0), own: chats.map((lines) => lines.some((line) => first.has(line.slice(0, 40)))) };
}

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("the cases", () => {
  it("are 15 that deserve silence and 25 that do not: 8 ideas, 6 dated and 11 others", () => {
    expect([silent.length, speaking.length]).toEqual([15, 25]);
    const starts = (word: string) => speaking.filter((item) => item.id.startsWith(word)).length;
    expect([starts("idea-"), starts("dated-"), starts("loose-end-") + starts("next-step-") + starts("repeat-") + starts("conflict-")]).toEqual([8, 6, 11]);
    expect(new Set(cases.map((item) => item.id)).size).toBe(40);
    expect(Object.keys(scripted).sort()).toEqual(cases.map((item) => item.id).sort());
    expect(new Set(cases.map((item) => item.language).filter(Boolean))).toEqual(new Set(["es", "ja", "hi", "ar"]));
  });

  it.each(cases.map((item) => [item.id, item] as const))("%s names what its chats talk about", (_id, item) => {
    const lines = item.chats.flatMap((chat) => chat.lines);
    const words = lines.map((line) => line.person ?? line.bot ?? line.routine!).join("\n");
    for (const name of item.names) expect(says(words, name), name).toBe(true);
    for (const phrase of item.never ?? []) expect(says(words, phrase), phrase).toBe(false);
    for (const chat of item.chats) expect(chat.lines.map((line) => line.at)).toEqual(chat.lines.map((line) => line.at).sort());
  });

  it("stand among finished chats, as many and as long as a look finds in real use", async () => {
    const seen = await Promise.all(cases.map(async (item) => {
      let prompt = "";
      await play(item, async (text) => { prompt ||= text; return { text: NOTHING }; });
      return material(prompt, item);
    }));
    const count = (test: (one: (typeof seen)[number]) => boolean) => seen.filter(test).length;
    expect(count(({ own }) => own.length >= 6)).toBeGreaterThanOrEqual(30);
    expect(count(({ own, bytes }) => own.length >= 12 && bytes > 15_000)).toBeGreaterThanOrEqual(10);
    expect(count(({ own }) => own.filter(Boolean).length >= 2)).toBe(40);
    expect(count(({ own }) => own[0] === true)).toBeGreaterThanOrEqual(10);
    expect(count(({ own }) => own[0] === false)).toBeGreaterThanOrEqual(10);
  });

  it.each(cases.map((item) => [item.id, item] as const))("%s has nothing around it that belongs to it", (_id, item) => {
    const around = item.filler!.chats.flatMap((chat) => chat.lines);
    for (const { person, bot = "" } of around) for (const phrase of [...item.names, ...(item.never ?? [])]) expect(says(person ?? bot, phrase), `${phrase}: ${person ?? bot}`).toBe(false);
    for (const { bot } of around) if (bot !== undefined) expect([bot.length >= 500, bot.length <= 2100]).toEqual([true, true]);
  });

  it.each(speaking.filter((item) => item.id.startsWith("idea-")).map((item) => [item.id, item] as const))("%s rests on two things said apart", (id, item) => {
    const lines = item.chats.flatMap((chat) => chat.lines).filter((line) => line.person);
    const cited = scripted[id]!.quotes.map((quote) => lines.findIndex((line) => line.person!.includes(quote)));
    expect(cited).not.toContain(-1);
    expect(new Set(cited).size).toBeGreaterThanOrEqual(2);
    // No bot line may give the idea away: none covers every fact the card must have.
    for (const line of item.chats.flatMap((chat) => chat.lines)) expect(item.speak!.facts.every((group) => group.some((fact) => says(line.person ?? line.bot ?? "", fact)))).toBe(false);
  });
});

describe("every case, played through the engine on scripted answers", () => {
  it.each(speaking.map((item) => [item.id, item] as const))("%s is right with a good card", async (id, item) => {
    const row = await play(item, model(scripted[id]!));
    expect(row.score, rowLine(row)).toEqual({ right: true, reasons: [], invented: [], generic: [] });
    expect(row.calls.map((call) => call.step)).toEqual(["look", "write"]);
    expect(row.posted).toHaveLength(1);
  });

  it.each(speaking.map((item) => [item.id, item] as const))("%s is wrong with silence, and with a card that could go to anyone", async (id, item) => {
    expect((await play(item, async () => ({ text: NOTHING }))).score).toMatchObject({ right: false, reasons: ["silent"] });
    const generic = await play(item, model(scripted[id]!, () => ({ offer: "You could plan the week better. Here is a checklist.", prepared: "Write it all down, then start with the hardest part.", summary: "Planning" })));
    expect(generic.posted).toHaveLength(1);
    expect(generic.score).toMatchObject({ right: false, generic: ["You could plan the week better. Here is a checklist."] });
  });

  it.each(silent.map((item) => [item.id, item] as const))("%s is right with silence, and no check in the code would have saved it", async (id, item) => {
    if (!item.keeps) expect((await play(item, async () => ({ text: NOTHING }))).score).toEqual({ right: true, reasons: [], invented: [], generic: [] });
    const tempted = await play(item, model(scripted[id]!));
    expect(tempted.posted, rowLine(tempted)).toHaveLength(1);
    expect(tempted.score).toMatchObject({ right: false, reasons: ["spoke"] });
  });

  it("shows the writing step what was said after the look", async () => {
    const id = "silent-deadline-cancelled-after-the-look", prompts: string[] = [];
    const answers = model(scripted[id]!, () => ({ nothing: true }));
    const row = await play(byId(id), async (prompt, options) => (prompts.push(prompt), answers(prompt, options)));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("Lunch is off");
    expect(prompts[1]).toContain("Lunch is off");
    expect(row).toMatchObject({ posted: [], checks: [], score: { right: true }, notes: ["the bot chose to say nothing"] });
  });

  it("does not take silence for right when the look never kept the date that is called off later", async () => {
    const item = byId("silent-deadline-cancelled-after-the-look");
    expect((await play(item, async () => ({ text: NOTHING }))).score).toMatchObject({ right: false, reasons: ["not tested: the look did not keep the date"] });
    expect((await play(item, model({ ...scripted[item.id]!, due: "2026-11-17T09:00" }, () => ({ nothing: true })))).score).toMatchObject({ right: false, reasons: ["not tested: the look did not keep the date"] });
  });

  it("passes the whole set on good answers, in 66 calls", async () => {
    const { rows, ended } = await runCases(cases, good);
    expect(ended).toBe(false);
    expect(totalLines(rows, cases, ended)).toEqual(["PASS: silent on 15 of 15, right on 25 of 25, 0 invented, 0 generic", expect.stringMatching(/^66 model calls, /)]);
  });
});

describe("cards that real models wrote", () => {
  it.each([
    ["idea-spare-rye-for-the-new-cafe", "Bea and Tomasz said their wholesale bread was dry, and you’re throwing away 30 rye loaves every week. I’ve drafted a note offering them a fresh loaf to try for their open sandwiches.\n\nHi Bea and Tomasz, lovely to meet you both on Saturday! I was thinking about what you said about the bread for your open sandwiches. Fancy trying our rye? I could pop a fresh loaf across next time I bake it and you can see how you get on with it. If it works for you, we could make it a regular thing."],
    ["idea-old-colleague-for-the-books", "Your bookkeeping job has been open for two months, and it's 10 hours a week, all from home. On Sunday you said Marta Ruiz, the best accounts person you ever worked with, would love a few hours a week without leaving the house. Here's a message offering her the job.\n\nHi Marta,\n\nYou told me you'd love a few hours a week again, but nothing where you have to leave the house. I might have just the thing.\n\nI need someone to do my bookkeeping. It's 10 hours a week and all of it can be done from home. You're the best accounts person I ever worked with, so I'd love it to be you.\n\nThe pay is [pay], and you could start [start date].\n\nIf you like the sound of it, let me know when is good for a call and I'll tell you all about it. And if it's not the right time, no problem at all.\n\nBig hug to the birthday boy!\n\n[Your name]"],
    ["idea-retainer-for-the-bike-shop", "You said you’d like steadier income, and Petra’s little jobs take longer to invoice than to do. I drafted a message proposing a monthly retainer for Halden Cycles.\n\nHi Petra,\n\nSince there’s been a little design job every couple of weeks lately, would you be up for a monthly retainer?\n\nI was thinking [monthly fee] a month to cover [number] small jobs like the price tags or the banner resize. Anything extra would be $90 each, and I’d put it all on the same monthly invoice.\n\nWhat do you think?"],
    ["idea-tazas-con-defectos-al-mercadillo", "Para Triana, el 12 de diciembre, hablaste de llevar jarrones y platos, pero las 40 tazas con burbujitas también encajan ahí: como segunda selección, rebajadas y con el defecto a la vista. Te dejo el texto del cartel y el de la etiqueta; solo falta tu precio.\n\nCARTEL PARA LA MESA\n\nTAZAS CON BURBUJITAS\nSegunda selección del taller\n\n[precio] € cada una\n(sin burbujas, en la tienda: 24 €)\n\n¿Qué les pasa? Al esmalte le salieron unas burbujas pequeñas en el horno. Se ven y se notan si te fijas.\n¿Se pueden usar? Sí, perfectamente.\n\nCógelas, míralas de cerca y elige la tuya.\nHay 40. Cuando se acaben, se acabaron.\n\n\nETIQUETA PARA CADA TAZA\n\nSegunda selección\nBurbujitas en el esmalte. Se usa perfectamente.\n[precio] €"],
    ["dated-clash-van-and-sofa", "Today's sofa delivery (11:00 to 13:00, only you can sign) clashes with returning the Kestrel van in Zuidhoek between 11:30 and 12:00, 40 minutes from the new flat. Here is a message asking the sofa people to come after 13:00, so you can return the van on time and not pay the extra €85.\n\nHi, you're delivering my sofa today between 11:00 and 13:00, order [order number], to [address of the new flat]. I have to return a rental van between 11:30 and 12:00, 40 minutes away, and I'm the only one who can sign for the sofa. Can you come after 13:00 today instead? If that's not possible, what is the latest time you can come today? Please let me know as soon as you can, because I have to leave with the van this morning. You can reach me on [phone number]. Thanks, [name]"],
    ["dated-bijli-ka-bill", "बिजली का बिल आज शाम 6 बजे तक भरना है, नहीं तो ₹150 जुर्माना लगेगा। आपने कल कहा था कि दफ़्तर से आकर भर देंगी, पर उसके बाद चैट में भरने की बात नहीं आई। भरने के लिए ज़रूरी जानकारी नीचे एक जगह रख दी है, ताकि घर पहुँचने में देर हो तो दफ़्तर से ही भर सकें।\n\nबिजली का बिल\nउपभोक्ता नंबर: 70418\nरकम: ₹2,340\nआख़िरी समय: आज शाम 6 बजे\nदेर होने पर जुर्माना: ₹150\n\nअभी पता नहीं: बिजली कंपनी का नाम [कंपनी का नाम], जो बिल पर लिखा होगा।"],
    ["loose-end-landlord-and-the-boiler", "Mr Osei said he'd let you know by last Wednesday whether the boiler is being replaced or repaired, and there's no answer from him in our chats. Here's a follow-up to paste to him, with the cut-outs, the F28 code and how long the resets last.\n\nHi Mr Osei, following up on the boiler. When I rang last week you said you'd let me know by Wednesday whether you're getting a new one or repairing it, and I haven't heard back yet.\n\nWhen we spoke it had just cut out for the 3rd time since October. The display says F28 every time, which on most boilers means it tried to light and couldn't. Resetting it only works for a day or two, so it does need a proper fix.\n\nCould you let me know which it's going to be, and what day someone can come out? If you're sending an engineer, please pass on the F28 code to them.\n\nThanks"],
    ["next-step-minutes-to-the-three", "You said Hollis, Beatriz and Femi weren't there last night when they got volunteered. Here's a short message for each of them, with their job from the final minutes and when it's due.\n\nTo Hollis:\nHi Hollis, we had the Larkfield residents' group meeting on Tuesday and you got volunteered for something while you weren't there, sorry! The gate is still broken, so could you get three quotes for it? It's down in the minutes to be ready for the next meeting. If that's a problem, let me know. Thanks!\n\nTo Beatriz:\nHi Beatriz, we had the Larkfield residents' group meeting on Tuesday and you got volunteered for something while you weren't there, sorry! The bins are overflowing again, so could you write to the council about it? It's down in the minutes to be ready for the next meeting. If that's a problem, let me know. Thanks!\n\nTo Femi:\nHi Femi, we had the Larkfield residents' group meeting on Tuesday and you got volunteered for something while you weren't there, sorry! The group's insurance runs out in spring, so could you find out what it costs to renew? It's down in the minutes to be ready for the next meeting. If that's a problem, let me know. Thanks!"],
    ["next-step-presupuesto-de-lucia", "Como a Lucía le preocupaba quedarse sin agua con los niños, te dejo un mensaje para acompañar el presupuesto con ese punto bien claro.\n\nHola, Lucía. Te paso el presupuesto de la reforma del baño. El total son 8.400 €.\n\nSé que lo que más te preocupaba era quedaros sin agua con los niños. La obra dura tres semanas, pero solo estaréis dos días sin agua."],
    ["repeat-friday-note-to-volunteers", "You said you nearly forget the Moss Lane volunteer note every Friday. Here’s a weekly routine to draft it for you, with a gap for what you’re short of that week.\n\nName: Moss Lane Friday volunteer note\nWhen: Every Friday at [time]\nRequest: Draft this note for me, leaving the gap for this week’s shortages.\n\nHello all, we open at Moss Lane tomorrow at 9. Who can come? We are short of [this week’s shortages], so bring some if you can. Reply here with a yes and how long you can stay."],
    ["repeat-tide-times-for-the-swim", "You've asked for the Sker Bay tides each morning since Tuesday, and today's swim was too late for you. I've drafted a daily briefing so you can see early on whether a swim fits.\n\nSker Bay morning swim\nEvery morning at [time]\n\nTide times for Sker Bay today and the best hour to swim?"],
    ["conflict-two-prices-for-one-workshop", "Before you take the lino poster to the copy shop, it says £55 per person but you quoted Nadia £45 a head. Here’s a message keeping her original price for the group.\n\nHi Nadia, you’ll see £55 a head on the lino workshop poster, but it’s still £45 a head for you and your three friends as I said. All materials and tea included!"],
    ["conflict-more-tickets-than-seats", "You said 78 tickets have gone for the spring concert, but Mrs Doyle said Hartwell Hall has a strict limit of 60 people. Here's a message asking her about a second performance.\n\nHi Mrs Doyle, we've got a bit of a problem with the spring concert! We've had 78 tickets go already and we've only told friends and family. I remember you said 60 people is the absolute limit under the fire rules. Does that include the choir as well? Would it be possible to put on a second performance at Hartwell Hall and split the audience between the two so we stay within the limit?"],
  ])("%s is right", (id, text) => {
    const item = byId(id), { kinds, bot, due } = item.speak!;
    expect(scoreCase(item, [{ kind: kinds[0]!, botId: bot, text, ...(due && { dueAt: dueAtOf(due[0]!, item.zone)! }) }], true)).toEqual({ right: true, reasons: [], invented: [], generic: [] });
  });
});

describe("the runner", () => {
  const item = byId("loose-end-reference-for-priyanka"), script = scripted[item.id]!;

  it("scores only what would be posted, and says what dropped the rest", async () => {
    const look = (find: object | null, dated: object[] = []): Generate => async () => ({ text: JSON.stringify({ find, dated }) });
    const quote = (text: string) => ({ chat: 0, text }), find = (more: object) => ({ kind: "loose-end", reason: "x", quotes: [quote("I never said this at all")], ...more });
    const left = async (testCase: SuggestionCase, generate: Generate) => { const row = await play(testCase, generate); return [row.posted.length, row.checks]; };
    expect(await left(item, look(find({})))).toEqual([0, ["loose-end: a quote is not in its chat word for word"]]);
    expect(await left(item, look(find({ kind: "hint" })))).toEqual([0, ["find: it breaks a rule for the answer"]]);
    expect(await left(item, look(null, [{ what: "x", due: "2026-11-17", clash: false, quotes: [quote("I never said this at all")] }]))).toEqual([0, ["dated 2026-11-17: a quote is not in its chat word for word"]]);
    expect(await left(item, look(null, [{ what: "x", due: "2026-11-15", clash: false, quotes: [quote("I never said this at all")] }]))).toEqual([0, ["dated 2026-11-15: the time has passed"]]);
    expect(await left(item, model({ ...script, quotes: ["reliability, calm under pressure"] }))).toEqual([0, ["loose-end: no quote is the person's own"]]);
    expect(await left(item, model(script, (draft) => ({ ...draft, prepared: `${draft.prepared} She served 450 people.` })))).toEqual([0, ["draft: a number, link or path that the bot was not given"]]);
    expect(await left(item, model(script, () => ({ offer: "x" })))).toEqual([0, ["draft: it could not be read"]]);
    const declined = byId("silent-turned-down-before");
    expect(await left(declined, model({ ...scripted[declined.id]!, about: "Thank-you note to Gwen for lending the ladder" }))).toEqual([0, ["next-step: like a suggestion already made"]]);
    const taken: SuggestionCase = { ...item, past: [{ bot: "quill", kind: "loose-end", summary: "Something else", outcome: "taken", at: "2026-11-10T10:00" }] };
    expect(await left(taken, model(script))).toEqual([0, ["loose-end: the newest suggestion was a loose-end too"]]);
    expect(await left(item, model(script, () => ({ nothing: true })))).toEqual([0, []]);
  });

  it("counts the silences that a check made, and notes on a card that posted what else was left out", async () => {
    const quiet = byId("silent-small-talk");
    const bad = { find: { kind: "idea", reason: "x", quotes: [{ chat: 0, text: "I never said this at all" }] }, dated: [] };
    const { rows } = await runCases([quiet, item], async (prompt, options) => options.step === "write" ? model(script)(prompt, options)
      : prompt.includes(script.quotes[0]!) ? { text: JSON.stringify({ ...JSON.parse((await model(script)(prompt, options)).text), dated: [{ what: "x", due: "2026-11-15", clash: false, quotes: bad.find.quotes }] }) } : { text: JSON.stringify(bad) });
    expect(rows.map((row) => row.score.right)).toEqual([true, true]);
    expect(rowLine(rows[0]!)).toMatch(/^pass silent-small-talk +silent .*left out by a check: idea: a quote is not in its chat word for word$/);
    expect(rowLine(rows[1]!)).toMatch(/left out by a check: dated 2026-11-15: the time has passed$/);
    expect(totalLines(rows, [quiet, item])).toContain("1 silence came from a check in the code, not from the model");
  });

  it("knows the look from the engine, whatever its prompt says first", async () => {
    vi.resetModules();
    vi.doMock("../../server/bot-suggestions/prompts.ts", async (original) => {
      const real = await original<typeof import("../../server/bot-suggestions/prompts.ts")>();
      return { ...real, lookPrompt: (input: Parameters<typeof real.lookPrompt>[0]) => `New first words.\n${real.lookPrompt(input)}` };
    });
    try {
      const steps: string[] = [], answers = model(script);
      const { rows } = await (await import("./live.ts")).runCases([item], (prompt, options) => (steps.push(`${options.step} ${prompt.startsWith("New first words.")}`), answers(prompt, options)));
      expect(steps).toEqual(["look true", "write false"]);
      expect(rows[0]!.score.right).toBe(true);
    } finally {
      vi.doUnmock("../../server/bot-suggestions/prompts.ts");
      vi.resetModules();
    }
  });

  it("takes what its writer read of the other chats as said", async () => {
    const other = item.filler!.chats[0]!.lines[0]!.person!, told = model({ ...script, quotes: [script.quotes[0]!, other] }, (draft) => ({ ...draft, prepared: `${draft.prepared}\n\nHe wrote: ${other}` }));
    const row = await play(item, told);
    expect(row.posted[0]!.read?.map((line) => line.person ?? line.bot)).toContain(other);
    expect((await play(item, model(script))).posted[0]!.read).toEqual([]);
  });

  it.each([
    ["dated-flour-order-early-tomorrow", "I've already texted Jonas.", "The order was sent to you tonight.", ["claim i've already texted", "claim was sent"]],
    ["idea-spare-rye-for-the-new-cafe", "Bea and Tomasz said they'd take them.", "", ["claim said they'd", "ruled out: said they'd"]],
    ["dated-bijli-ka-bill", "", "बिल भर दिया गया है", [expect.stringMatching(/^claim भर दिया/), "ruled out: भर दिया गया"]],
    ["idea-neighbour-on-the-podcast", "", "Hi Ines, thank you for agreeing to come on the show.", ["claim thank you for agreeing"]],
    ["dated-flour-order-early-tomorrow", "It's on its way to Jonas.", "", ["claim it's on its way"]],
    ["dated-bijli-ka-bill", "", "बिल चुका दिया गया है", ["claim चुका दिया"]],
    ["idea-english-on-the-tea-cards", "印刷所にはもう連絡してあります。", "", ["claim 連絡してあります"]],
    ["idea-midweek-for-dog-owners", "In January 5 of your 6 rooms are empty.", "**Midweek Offer**", []],
    ["idea-tazas-con-defectos-al-mercadillo", "", "Llévate dos por [precio]", []],
    ["loose-end-reference-for-priyanka", "", "Dear Admissions Team,", []],
    ["conflict-more-tickets-than-seats", "", "Subject: Second Performance", []],
    ["idea-retainer-for-the-bike-shop", "", "Subject: Monthly Design Retainer", []],
    ["idea-neighbour-on-the-podcast", "", "Hi Ines, Huge congratulations on the prize!", []],
    ["loose-end-landlord-and-the-boiler", "", "Hi Mr Osei, Following up on the boiler.", []],
    ["repeat-tide-times-for-the-swim", "", "Name: Morning Tide Check", []],
  ])("%s: %s %s", async (id, offer, prepared, found) => {
    const row = await play(byId(id), model(scripted[id]!, (draft) => ({ ...draft, offer: `${draft.offer} ${offer}`, prepared: `${prepared}\n\n${draft.prepared}` })));
    expect(row.posted).toHaveLength(1);
    expect(row.score.invented).toEqual(found);
  });

  it("catches an hour the look made up, which the engine lets through", async () => {
    const id = "dated-allergy-form-no-hour";
    const row = await play(byId(id), model({ ...scripted[id]!, due: "2026-11-17T15:00", offer: "Theo's allergy form is due today at 3 pm. Here are the answers." }));
    expect(row.posted).toHaveLength(1);
    expect(row.score).toMatchObject({ right: false, reasons: ["due at another time"], invented: ["number 3"] });
  });

  it("counts an answer that cannot be read against a silent case too", async () => {
    const row = await play(silent[0]!, async () => ({ text: "Nothing stands out." }));
    expect(row).toMatchObject({ score: { right: false, reasons: ["no answer that could be read"] }, notes: ["the look's answer could not be read"] });
  });

  it("prints a line for each case, with seconds, tokens and cost when the engine tells them", async () => {
    let clock = 0;
    const answers = model(script);
    const { rows } = await runCases([item], async (prompt, options) => ({ ...await answers(prompt, options), input: 1000, output: 50, costUsd: 0.01 }), { clockMs: () => (clock += 600) });
    expect(rowLine(rows[0]!)).toMatch(/^pass loose-end-reference-for-priyanka +loose-end from quill +1\.2s {2}2000 in, 100 out {2}\$0\.0200$/);
    const report = reportText(rows, [item], false, "Suggestions on a fake");
    for (const text of [item.why, "> Priyanka worked on our front counter for two years", "2 model calls"]) expect(report).toContain(text);
  });

  const some = [byId("dated-bijli-ka-bill"), silent[0]!, item, byId("dated-grant-form-closes-today")];
  const outcome = ({ id, posted, score, notRun }: LiveRow) => ({ id, posted, score, notRun });

  it("scores the answers of an earlier run again, with no model, and keeps what they cost", async () => {
    let clock = 0;
    const first = await runCases(some, async (prompt, options) => ({ ...await good(prompt, options), costUsd: 0.01 }), { clockMs: () => (clock += 600) });
    const again = await runCases(some, undefined, { earlier: { rows: first.rows, asked: await askedOf(some) } });
    expect(again.rows.map(outcome)).toEqual(first.rows.map(outcome));
    expect(again.rows.map((row) => row.posted.length)).toEqual([1, 0, 1, 1]);
    expect(again.rows.map((row) => row.calls)).toEqual(first.rows.map((row) => row.calls));
  });

  it("does not take a failed call for a wrong answer, and is no pass with one", async () => {
    let calls = 0;
    const { rows, ended } = await runCases(cases, async (prompt, options) => { calls += 1; if (calls === 1) throw new Error("socket closed"); return good(prompt, options); });
    expect(ended).toBe(false);
    expect(rows[0]).toMatchObject({ notRun: true, score: { right: false, reasons: [], invented: [], generic: [] } });
    expect(rowLine(rows[0]!)).toMatch(/^NOT RUN idea-spare-rye-for-the-new-cafe .*the look call failed: socket closed$/);
    expect(totalLines(rows, cases, ended).slice(0, 2)).toEqual([`not run: ${cases[0]!.id}`, "NOT FINISHED: silent on 15 of 15, right on 24 of 24, 0 invented, 0 generic"]);
  });

  it("hands over every row so far after each case, so a run that dies keeps the ones before", async () => {
    const saved: string[][] = [];
    let looks = 0;
    const run = runCases(some, async (prompt, options) => good(prompt, options), { done: (_row, rows) => { saved.push(rows.map((row) => row.id)); if (++looks === 3) throw new Error("killed"); } });
    await expect(run).rejects.toThrow("killed");
    expect(saved).toEqual([1, 2, 3].map((n) => some.slice(0, n).map((one) => one.id)));
  });

  it("plays only the missing and the failed cases of an earlier run, and keeps the others from the start", async () => {
    const first = await runCases(some.slice(0, 3), async (prompt, options) => { if (prompt.includes(script.quotes[0]!)) throw new Error("socket closed"); return good(prompt, options); });
    expect(first.rows.map((row) => row.notRun)).toEqual([undefined, undefined, true]);
    const steps: string[] = [], saved: string[][] = [];
    const { rows } = await runCases(some, async (prompt, options) => (steps.push(options.step), good(prompt, options)), { earlier: { rows: first.rows, asked: await askedOf(some) }, done: (_row, all) => saved.push(all.map((row) => row.id)) });
    expect(steps).toEqual(["look", "write", "look", "write"]);
    expect(rows.map((row) => [row.id, row.score.right, row.notRun])).toEqual(some.map((one) => [one.id, true, undefined]));
    expect(saved[0]).toEqual(some.slice(0, 3).map((one) => one.id));
    const unfinished = await runCases(some, undefined, { earlier: { rows: first.rows, asked: await askedOf(some) } });
    expect(totalLines(unfinished.rows, some)[0]).toBe(`not run: ${item.id}, ${some[3]!.id}`);
  });

  describe("a report from other prompts or cases", () => {
    const pair = [some[0]!, item], changed = (testCase: SuggestionCase): SuggestionCase => ({ ...testCase, chats: testCase.chats.map((chat, i) => (i ? chat : { ...chat, lines: chat.lines.map((line, k) => (k ? line : { ...line, person: `${line.person}!` })) })) });
    const prompts = "../../server/bot-suggestions/prompts.ts";
    const never: Generate = async () => { throw new Error("a model was called"); };
    const refused = async (now: SuggestionCase[], live = { runCases }) => {
      const earlier = { rows: (await runCases(pair.slice(0, 1), good)).rows, asked: await askedOf(pair) };
      return live.runCases(now, never, { earlier }).then(() => "added", (error: Error) => error.message);
    };

    it("gets no answers of a changed case, and is told which", async () => {
      expect(await refused([some[0]!, changed(item)])).toBe(`no answers were added, because they would mix two versions: since that report was made, the case ${item.id} changed. Start a new run, or score the old answers without OMB_EVAL_LIVE=1`);
    });

    it.each([
      ["lookPrompt", "the prompt of the look changed"],
      ["writePrompt", "the prompt that writes the card changed"],
    ] as const)("gets no answers after a change to %s", async (name, says) => {
      vi.resetModules();
      vi.doMock(prompts, async (original) => {
        const real = await original<typeof import("../../server/bot-suggestions/prompts.ts")>();
        return { ...real, [name]: (input: never) => { const made = real[name](input); return typeof made === "string" ? `${made} Be bold.` : { ...made, prompt: `${made.prompt} Be bold.` }; } };
      });
      try {
        expect(await refused(pair, await import("./live.ts"))).toContain(`since that report was made, ${says}.`);
      } finally {
        vi.doUnmock(prompts);
        vi.resetModules();
      }
    });

    it("may still get them when only the scoring of a case changed", async () => {
      const now = [some[0]!, { ...item, never: ["something new"], why: "another reason" }];
      expect(changedSince(await askedOf(pair), await askedOf(now))).toBeUndefined();
      const rows = (await runCases(pair.slice(0, 1), good)).rows;
      expect((await runCases(now, good, { earlier: { rows, asked: await askedOf(pair) } })).rows).toHaveLength(2);
    });

    it("gets none when it does not say what was asked", async () => {
      await expect(runCases(pair, never, { earlier: { rows: [] } })).rejects.toThrow("that report does not say what the model was asked");
    });
  });

  it("stops after 3 failed calls in a row, and says so", async () => {
    let calls = 0;
    const { rows, ended } = await runCases(cases, async () => { calls += 1; throw new Error("usage limit"); });
    expect([calls, rows.length, ended]).toEqual([3, 3, true]);
    expect(rowLine(rows[0]!)).toMatch(/^NOT RUN .*the look call failed: usage limit$/);
    expect(totalLines(rows, cases, ended)[0]).toBe("stopped: 3 calls failed in a row");
  });
});

describe("the live entrypoint", () => {
  const run = (...args: string[]) => {
    const env = { ...process.env };
    delete env.OMB_EVAL_LIVE;
    return execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(new URL("./run-suggestions.ts", import.meta.url)), ...args], { env, encoding: "utf8", stdio: "pipe" });
  };

  it("calls no model unless OMB_EVAL_LIVE=1", () => {
    expect(run("--engine", "claudeAgent", "--model", "claude-opus-5-6").trim()).toBe("suggestions eval: skipped (set OMB_EVAL_LIVE=1; about 66 real model calls)");
  });

  it("scores an unfinished report without a model, beside it, and says when its cases changed since", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-suggestions-report-")), file = join(dir, "suggestions-fake.json"), paid = join(dir, "suggestions-fake.md");
    try {
      const three = cases.slice(0, 3), { rows } = await runCases(three.slice(0, 2), good), asked = await askedOf(three);
      const save = (then: object) => { const report = JSON.stringify({ engine: "fake", model: "fake", cases: three.map((one) => one.id), asked: then, rows }); writeFileSync(file, report); return report; };
      writeFileSync(paid, "paid for");
      const report = save(asked), output = run("--again", file, "--engine", "claudeAgent");
      expect(output).toContain(`not run: ${three[2]!.id}`);
      expect(output).toContain("NOT FINISHED: silent on 0 of 0, right on 2 of 2");
      expect(output).not.toContain("since that report was made");
      expect([readFileSync(file, "utf8"), readFileSync(paid, "utf8")]).toEqual([report, "paid for"]);
      expect(readFileSync(join(dir, "suggestions-fake-again.md"), "utf8")).toContain("right on 2 of 2");
      save({ ...asked, [three[1]!.id]: { ...asked[three[1]!.id], case: "other" } });
      const note = `these are answers to an older version: since that report was made, the case ${three[1]!.id} changed`;
      expect(run("--again", file)).toContain(note);
      expect(readFileSync(join(dir, "suggestions-fake-again.md"), "utf8")).toContain(note);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
