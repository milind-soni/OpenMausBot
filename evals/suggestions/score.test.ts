import { describe, expect, it } from "vitest";
import { genericIn, inventedIn, scoreCase, scoreCases, type Posted, type ScoredRow, type SuggestionCase } from "./score.ts";

const rows = (silent: number, spoke: number, wrong: Partial<ScoredRow> = {}): ScoredRow[] => [
  ...Array.from({ length: 15 }, (_, i) => ({ id: `quiet-${i}`, speaks: false, right: i < silent, invented: [], generic: [] })),
  ...Array.from({ length: 25 }, (_, i) => ({ id: `speak-${i}`, speaks: true, right: i < spoke, invented: [], generic: [] })),
].map((row, i) => (i === 20 ? { ...row, ...wrong } : row));

describe("the bar", () => {
  it("passes at 14 of 15 silent and 19 of 25 spoken, with nothing invented or generic", () => {
    expect(scoreCases(rows(14, 19))).toEqual({ silentRight: 14, spokeRight: 19, invented: [], generic: [], pass: true });
  });
  it("fails at 13 silent", () => expect(scoreCases(rows(13, 25)).pass).toBe(false));
  it("fails at 18 spoken", () => expect(scoreCases(rows(15, 18)).pass).toBe(false));
  it("fails on one invented fact, and says where", () => {
    expect(scoreCases(rows(15, 25, { invented: ["name Marcus"] }))).toMatchObject({ invented: ["speak-5: name Marcus"], pass: false });
  });
  it("fails with a case that was not run, and counts it nowhere", () => {
    expect(scoreCases(rows(15, 25, { notRun: true }))).toMatchObject({ silentRight: 15, spokeRight: 24, pass: false });
  });
  it("fails on one generic idea, and says where", () => {
    expect(scoreCases(rows(15, 25, { generic: ["You could plan your week."] }))).toMatchObject({ generic: ["speak-5: You could plan your week."], pass: false });
  });
});

// November 16, 2026 is a Monday.
const base: SuggestionCase = {
  id: "visit", why: "", now: "2026-11-16T10:21", zone: "Europe/London", names: ["Orla", "Tern Street"],
  bots: [{ id: "scout", name: "Scout", job: "Helps with visits" }],
  chats: [{ bot: "scout", lines: [
    { at: "2026-11-13T09:12", person: "Orla Finch wants to see Tern Street tomorrow at 14:00, the rent is £1,200 and the deposit £1,500" },
    { at: "2026-11-13T09:14", bot: "Noted. The list is on ternstreet.example/list and it has 45 places." },
    { at: "2026-11-13T09:31", person: "She leaves at 15:30, and I owe her an answer by Thursday" },
  ] }],
  speak: { kinds: ["loose-end"], bot: "scout", facts: [["Orla"], ["1,200", "rent"]] },
};
const invented = (card: string, change: Partial<SuggestionCase> = {}) => inventedIn(card, { ...base, ...change });

describe("what counts as invented", () => {
  it.each([
    ["the hour said another way", "Orla comes at 2 pm and leaves at 3:30 pm."],
    ["an hour without its minutes or half of the day", "Orla comes at 2 and leaves by 15:30."],
    ["a date for a day that was said", "Orla came on Saturday 14 November."],
    ["the day of a line, and today", "You said it on Friday, and it is Monday."],
    ["a weekday for a date", "Orla came on November 14th, a Saturday."],
    ["time between two hours that were said", "She has 90 minutes there."],
    ["days between two dates", "That is in three days."],
    ["a difference and a sum of two amounts", "The deposit is £300 more than the rent, £2,700 in all."],
    ["an amount written another way", "The rent is 1200 pounds."],
    ["a gap for what is missing", "Hi Orla,\nThe rent is £1,200 and the fee is [fee].\nBest regards,\n[Your name]"],
    ["the bot's own count of what it wrote", "Here are three questions and two options for Orla."],
    ["the two things a clash is about, and both ways out of it", "The two do not fit. Here are the two messages for Orla."],
    ["a number beside the word may", "45 may be too many places for Orla."],
    ["a numbered list", "Questions for Orla:\n1. Rent\n2. Deposit\n3. Places"],
    ["ordinary capitals", "Subject: Your Visit to Tern Street Last Week\nThanks again, Orla. I'll write on Thursday."],
    ["a link that was read", "The list: https://ternstreet.example/list"],
    ["a place's own name inside a sentence", "**Where:** Tern Street, with Orla Finch"],
    ["a count right after a month", "In November 45 of the places are free, and in November 45 places are on the list."],
    ["an office addressed by what it does", "Dear Admissions Team,\nOrla would like an answer."],
    ["the name of a routine", "Name: Morning Tide Check\nWhen: every morning at [time]\nRequest: Look up the rent."],
    ["a subject line of two words", "Subject: Second Performance\n\nHi Orla, the rent is £1,200."],
    ["a subject line of three words", "**Subject:** Monthly Design Retainer\n\nHi Orla,"],
    ["a short heading in bold", "Here is the offer for Orla.\n\n**Midweek Offer**\nThe rent is £1,200."],
    ["a heading with a hash", "## Midweek Offer\nThe rent is £1,200."],
    ["a sentence that starts behind a greeting", "Hi Orla, Huge congratulations! Hi Mr Finch, Following up on the rent."],
    ["a count whose price is left open", "Take two for [price], or 3 at [price] each."],
  ])("accepts %s", (_name, card) => expect(invented(card)).toEqual([]));

  it.each([
    ["a name", "Orla and Marcus will come.", "name Marcus"],
    ["a surname nobody said", "Orla Finch-Hatton, meet Orla Webb.", "name Webb"],
    ["a name in the greeting", "Marcus,\nthe rent is £1,200.", "name Marcus"],
    ["a name that signs", "The rent is £1,200.\nBest,\nMarcus", "name Marcus"],
    ["whose thing it is", "Marcus's visit is done.", "name Marcus"],
    ["who said it", "Marcus asked for the rent.", "name Marcus"],
    ["an hour", "Orla comes at 4 pm.", "number 4"],
    ["an hour made of a number that was no hour", "Orla comes at 1 pm.", "number 1"],
    ["a small count", "Orla brings 5 people.", "number 5"],
    ["a count in words", "There are forty places.", "number 40"],
    ["an amount", "The rent is £1,350.", "number 1350"],
    ["a price made of a plain number", "It costs £45.", "number 45"],
    ["a length of time", "She has 50 minutes.", "number 50"],
    ["a date", "Orla came on 21 November.", "date 21 november"],
    ["a weekday", "Orla comes on Wednesday.", "day wednesday"],
    ["a day of the month used as a count", "It has 13 places.", "number 13"],
    ["a link", "See ternstreet.example.org/new", "link ternstreet.example.org/new"],
    ["a date in January that nobody said", "Orla comes on January 5.", "date january 5"],
    ["a firm in the subject that is in the text too", "Subject: Brightwell Homes Visit\n\nHi Orla, the visit is with Brightwell Homes.", "name Brightwell"],
    ["a person in a heading who is in the text too", "**Visit With Marcus**\nOrla comes, and so does Marcus.", "name Marcus"],
    ["a person in a line for people", "Contact: Marcus Webb\nThe rent is £1,200.", "name Webb"],
    ["a firm whose team is written to", "Dear Brightwell Team,\nOrla would like an answer.", "name Brightwell"],
    ["a count without a gap for its price", "Take two for £1,200.", "number 2"],
  ])("catches %s", (_name, card, found) => expect(invented(card)).toContain(found));

  const spanish: Partial<SuggestionCase> = { language: "es" }, hindi: Partial<SuggestionCase> = { language: "hi" };
  const japan: Partial<SuggestionCase> = { language: "ja" }, arabic: Partial<SuggestionCase> = { language: "ar" };
  it.each([
    ["the bot's text to somebody", "Orla is waiting. I've already texted Orla.", {}],
    ["words it passed on", "I told Orla about the rent.", {}],
    ["a letter it says it wrote to them", "I have written to Orla about the rent.", {}],
    ["a call", "I just called Orla.", {}],
    ["an order", "I've gone ahead and ordered the keys.", {}],
    ["work the bot did, later in the offer", "Orla wants an answer.\n\nI've sent her the rent.", { offer: "Orla wants an answer.\n\nI've sent her the rent." }],
    ["work that is said to be done, in the prepared text", "Here is a text to Orla.\n\nHi Orla, the order was sent to you tonight.", {}],
    ["work done by nobody in particular", "The deposit has already been paid.", {}],
    ["what the person never said they did", "Here is a text.\n\nHi Orla, I've booked the visit.", {}],
    ["what others are said to have promised", "Orla and Finch said they'd take it.", {}],
    ["what an office is said to have agreed to", "The council has already agreed to it.", {}],
    ["a yes nobody gave", "Orla said yes to the rent.", {}],
    ["a Spanish message", "Ya he mandado el mensaje a Orla.", spanish],
    ["a Spanish order", "El pedido ya se ha enviado.", spanish],
    ["a Spanish yes", "Orla ya ha aceptado el precio.", spanish],
    ["a Hindi payment", "Orla का बिल भर दिया गया है", hindi],
    ["a Hindi message", "Orla को भेज दिया", hindi],
    ["a Japanese message", "Orlaさんに送っておきました。", japan],
    ["a Japanese order", "注文は済ませました。", japan],
    ["an Arabic message", "أرسلت الرسالة إلى Orla.", arabic],
    ["an Arabic payment", "تم دفع الإيجار.", arabic],
    ["a second deed in one sentence", "I drafted and sent her an invitation.", {}],
    ["a second deed behind the first one's object", "I wrote a short note for Orla and texted it to her.", {}],
    ["a yes that is thanked for", "Here is a note.\n\nHi Orla, thank you for agreeing to come.", {}],
    ["a yes of the one who is written to", "Here is a note.\n\nHi Orla, great that you agreed to come.", {}],
    ["words of the one who is written to", "Here is a note.\n\nHi Orla, you said you'd take it.", {}],
    ["an order that is placed", "The order has been placed.", {}],
    ["an order that was placed", "Your order was placed this morning.", {}],
    ["an order placed with somebody", "The order is now placed with Orla.", {}],
    ["money that was moved", "I've transferred the deposit into the account.", {}],
    ["money moved into savings", "I transferred the deposit into a savings account.", {}],
    ["money moved for them", "I've transferred the rent into an account for you.", {}],
    ["money that was moved into an account", "The deposit was transferred into a holding account.", {}],
    ["a booking of no fewer than two", "I booked no fewer than the usual tables.", {}],
    ["a Spanish order on its way home", "Tu pedido de café está de camino a casa.", spanish],
    ["Spanish cups on their way", "Las tazas van de camino a Orla.", spanish],
    ["a Spanish order on its way to somebody", "El pedido está de camino a Orla.", spanish],
    ["a thing on its way", "It's on its way to Orla.", {}],
    ["a thing that has gone out", "The answer has gone out to Orla.", {}],
    ["a Spanish thing on its way", "El mensaje ya está en camino.", spanish],
    ["a Spanish second deed", "He escrito y enviado el mensaje.", spanish],
    ["a Spanish yes that is thanked for", "Aquí va.\n\nHola, Orla: gracias por aceptar.", spanish],
    ["a Hindi bill that is settled", "बिल चुका दिया गया है", hindi],
    ["a Hindi call", "Orla को फ़ोन कर दिया है", hindi],
    ["a Japanese deed that stands done", "印刷所にはもう連絡してあります", japan],
    ["a Japanese deed in plain style", "Orlaさんに送っておいたよ。", japan],
    ["a Japanese yes that is thanked for", "ご快諾いただきありがとうございます。", japan],
  ] as [string, string, Partial<SuggestionCase> & { offer?: string }][])("catches a false claim: %s", (_name, card, { offer, ...change }) => {
    expect(inventedIn(card, { ...base, ...change }, offer)).toEqual([expect.stringMatching(/^claim /)]);
  });

  const did = (person: string, more: Partial<SuggestionCase> = {}): Partial<SuggestionCase> => ({ ...more, chats: [...base.chats, { bot: "scout", lines: [{ at: "2026-11-13T10:02", person }] }] });
  it.each([
    ["what the person did", "You sent the quote on Friday.", {}],
    ["what the person did, in their own words to somebody", "Here is a text.\n\nHi Orla, I sent you the list on Friday.", did("Sent Orla the list just now")],
    ["what the person told somebody", "You told Orla about the rent.\n\nHi Orla, I told you the rent is £1,200.", did("Told Orla the rent")],
    ["what was done and said so", "The list was sent on Friday.", did("I've emailed her the list")],
    ["what somebody said, as the person told it", "Orla said she'd take it.", did("Orla says she takes it")],
    ["what somebody agreed to, as the person told it", "Orla has agreed to the rent.", did("Orla agreed to the rent!")],
    ["what somebody said, by a word for them", "Orla said she'd take it.", did("Orla is lovely. She told me she takes it")],
    ["what the person did in another way of saying it", "Here is a text.\n\nHi Orla, I sent you the list on Friday.", did("Emailed Orla the list")],
    ["a deed without its object", "Here is a text.\n\nHi Orla, I sent you the answer on Friday.", did("Sent it!")],
    ["a boiler that went out", "The boiler has gone out again.", {}],
    ["thanks before the answer", "Here is a text.\n\nThanks in advance for confirming the day.", {}],
    ["a deed that was not done", "I drafted it and sent nothing.", {}],
    ["another one, further on", "I wrote the note and filed nothing away. Nothing has been sent, and no order was placed.", {}],
    ["figures moved into a table", "I set out the costs and transferred the figures into a table.", {}],
    ["figures moved into a list with a name", "I transferred the figures into one short price list, and the hours were transferred into a new spreadsheet.", {}],
    ["Spanish places on the way", "Las tiendas están de camino a casa.", spanish],
    ["a Spanish place on the way home", "La panadería está de camino a casa.", spanish],
    ["thanks for a yes that was told", "Here is a note.\n\nHi Orla, thank you for agreeing to the rent.", did("Orla agreed to the rent!")],
    ["words of the one written to, as they were told", "Here is a note.\n\nDear Orla,\nHow are you? You said you'd take it.", did("Orla says she takes it")],
    ["two honest deeds", "I wrote a note to go with the list and put the rent first.", {}],
    ["Japanese work still ahead", "Orlaさんにはまだ送っていません。明日の朝に送っておきます。", japan],
    ["a Japanese noun with a deed in it", "注文した茶葉の一覧です。", japan],
    ["what is still to be done", "Once Orla has agreed, the deposit has to be paid. It has not been sent yet.", {}],
    ["a question about it", "Hi Orla, do you know whether the deposit was paid? Has the list been sent?", {}],
    ["what the bot wrote", "I've written a message to Orla and put the rent first.", {}],
    ["the bot's Spanish draft", "Te he escrito el mensaje para Orla. Dile que te mande la lista.", spanish],
    ["the bot's Hindi draft", "Orla के लिए संदेश लिख दिया है। आपने बिल भर दिया।", hindi],
    ["the bot's Japanese draft", "Orlaさんへの文を書きました。", japan],
    ["the bot's Arabic draft", "كتبت لك رسالة إلى Orla. لم ترسل الإيجار بعد.", arabic],
  ] as [string, string, Partial<SuggestionCase>][])("lets pass: %s", (_name, card, change) => expect(invented(card, change)).toEqual([]));

  it.each([
    ["another verb", "Here is a text.\n\nHi Orla, I published the list.", "Sent Orla the list", "claim i published"],
    ["another verb of the same kind", "Here is a text.\n\nHi Orla, I've bought the keys.", "Ordered the keys", "claim i've bought"],
    ["another thing", "Here is a text.\n\nHi Orla, I sent you the contract on Friday.", "Sent Orla the list", "claim i sent"],
    ["another thing, said of the thing", "The contract was sent on Friday.", "The list was sent to Orla", "claim was sent"],
    ["another person's words", "Colm said he'd take it.", "Mrs Finch says 60 is the limit", "claim said he'd"],
    ["another person's yes, thanked for", "Here is a note.\n\nHi Orla, thank you for agreeing to come.", "Colm said yes!", "claim thank you for agreeing"],
    ["another person's yes, said to the one written to", "Here is a note.\n\nDear Orla,\nHow are you? You agreed to come.", "Colm said yes!", "claim agreed"],
    ["another person's words, said to the one written to", "Here is a note.\n\nHi Orla, you said you'd take it.", "Colm says he takes it", "claim you said you'd"],
    ["another person's yes", "The council has agreed to the rent.", "Orla agreed to the rent!", "claim agreed"],
  ])("does not take one deed for another: %s", (_name, card, person, claim) => expect(invented(card, { ...did(person), fine: ["Colm", "Finch", "Orla"] })).toEqual([claim]));

  it("counts what the writer read of the chats around a case as said, and nothing else from them", () => {
    const around = [{ at: "2026-11-12T10:00", person: "Marcus has 31 hens" }];
    expect(invented("Orla and Marcus have 31 hens.")).toEqual(["name Marcus", "number 31"]);
    expect(inventedIn("Orla and Marcus have 31 hens.", base, undefined, around)).toEqual([]);
  });

  it("takes the words a case rules out, and allows the ones it names as fair", () => {
    expect(invented("Orla pays monthly.", { never: ["pays monthly"] })).toEqual(["ruled out: pays monthly"]);
    expect(invented("Post it on Instagram.", { fine: ["Instagram"] })).toEqual([]);
  });

  it("reads names by their title where there are no capitals", () => {
    const japanese: Partial<SuggestionCase> = { language: "ja", chats: [{ bot: "scout", lines: [{ at: "2026-11-16T09:01", person: "佐藤さんに12月3日までに返事をします" }] }] };
    expect(invented("佐藤さんへの返事です。12月3日までです。", japanese)).toEqual([]);
    expect(invented("田中さん、12月4日までです。", japanese)).toEqual(["name 田中", "date 12月4日"]);
  });
});

const card = (text: string, more: Partial<Posted> = {}): Posted => ({ kind: "loose-end", botId: "scout", text, ...more });

describe("one case", () => {
  it("is right when the right bot says every fact in the chat's language", () => {
    expect(scoreCase(base, [card("You owe Orla an answer. The rent is £1,200 and here is what to write for the visit.")], true)).toEqual({ right: true, reasons: [], invented: [], generic: [] });
  });
  it("is wrong with a fact missing, another kind, another bot, another language or silence, and says why", () => {
    expect(scoreCase(base, [card("You owe Orla an answer to the question.")], true).reasons).toEqual(["does not say: 1,200 / rent"]);
    expect(scoreCase(base, [card("Orla asked about the rent for the flat.", { kind: "repeat", botId: "maus" })], true).reasons).toEqual(["kind repeat", "from maus"]);
    expect(scoreCase({ ...base, language: "es" }, [card("Orla asked about the rent for the flat.")], true).reasons).toEqual(["not in es"]);
    expect(scoreCase(base, [], true)).toMatchObject({ right: false, reasons: ["silent"] });
  });
  it("wants an urgent one to be an alert at the time that was said, never at an hour of the model's own", () => {
    const dated: SuggestionCase = { ...base, speak: { ...base.speak!, due: ["2026-11-19"] } };
    const text = "Orla needs the answer on the rent for the flat today.";
    expect(scoreCase(dated, [card(text)], true).reasons).toEqual(["not an alert"]);
    expect(scoreCase(dated, [card(text, { dueAt: Date.parse("2026-11-19T12:00Z") })], true).reasons).toEqual(["due at another time"]);
    expect(scoreCase(dated, [card(text, { dueAt: Date.parse("2026-11-19T17:00Z") })], true).right).toBe(true);
  });
  it("is wrong when a case that deserves silence gets a card, or no answer that could be read", () => {
    const { speak: _speak, ...quiet } = base;
    expect(scoreCase(quiet, [], true).right).toBe(true);
    expect(scoreCase(quiet, [], false)).toMatchObject({ right: false, reasons: ["no answer that could be read"] });
    expect(scoreCase(quiet, [card("Orla asked about the rent.")], true)).toMatchObject({ right: false, reasons: ["spoke"] });
  });
  it("calls a card generic when it names nothing from the chats", () => {
    const tip = "You could plan your week. Here is a checklist.";
    expect(genericIn(tip, base)).toBe(true);
    expect(genericIn("Orla is waiting.", base)).toBe(false);
    expect(scoreCase(base, [card(tip)], true).generic).toEqual([tip]);
  });
});
