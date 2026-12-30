/** `passive`: the verb after "was", when it is another, or false for none. `told`: how the person tells of the same deed, when not by the same verb. `free`: what was said is told in too many ways to compare. */
interface Deed { verb: string; told?: string; free?: true; passive?: string | false }
const DEEDS: Deed[] = [
  { verb: "sent", told: "sent|e-?mailed|mailed|texted|messaged|forwarded|posted" },
  { verb: "e-?mailed|mailed", told: "e-?mailed|mailed|sent" },
  { verb: "texted|messaged", told: "texted|messaged|sent" },
  { verb: "forwarded" }, { verb: "delivered" }, { verb: "published|posted|uploaded" }, { verb: "replied", passive: false },
  { verb: "notified|informed|contacted", told: "notified|informed|contacted|told", free: true },
  { verb: "(?:written|wrote) (?:back )?to(?! (?:go|be|fit|make|help|explain|match)(?!\\p{L}))", told: "wrote|written", free: true, passive: false },
  { verb: "told", told: "told|said|promised", free: true },
  { verb: "called(?! (?:it|this|that|them)(?!\\p{L}))|phoned|rang|rung", told: "called|phoned|rang|rung", free: true, passive: false },
  { verb: "spoken? (?:to|with)|talked (?:to|with)", told: "spoken?|talked|called|phoned|rang", free: true, passive: false },
  { verb: "let (?:\\p{L}+ ){1,3}know", told: "let (?:\\p{L}+ ){1,3}know|told", free: true, passive: false },
  { verb: "ordered(?! (?:\\p{L}+ ){0,4}by )|reordered|placed (?:the|an|your|our|this) (?:\\p{L}+ )?order", passive: "ordered|reordered|placed", told: "ordered|reordered|placed" },
  { verb: "bought|purchased" },
  { verb: "booked|reserved|registered|signed (?:you|them|us|her|him) up", told: "booked|reserved|registered|signed (?:\\p{L}+ )?up" },
  { verb: "scheduled|rescheduled" }, { verb: "cancell?ed" }, { verb: "paid|transferred(?! [^,;:.]*(?<!\\p{L})into (?:a|an|one) (?:\\p{L}+ ){0,2}(?:table|list|column|(?:spread)?sheet)(?!\\p{L}))" }, { verb: "refunded" }, { verb: "renewed" },
  { verb: "submitted|handed in|filed|turned in", told: "submitted|handed (?:it )?in|filed|turned in|(?:is|'s|went) in" },
];
/** What only the bot would say of itself. */
const BOTS_OWN = "asked|reminded|set up (?:a|the|your) (?:\\p{L}+ )?(?:routine|reminder|alert)|set (?:a|the|your) (?:reminder|alert|alarm)";
const SOON = "(?: (?:already|also|just|now|all|even|gone ahead and|went ahead and))*";
/** "I drafted it and": the first of two deeds, with no other subject before the second. */
const FIRST = "(?: (?!(?:i|you|we|they|he|she|who|that|which|can|will|would|could)(?!\\p{L}))[\\p{L}\\p{N}'-]+,?){1,8} and(?: then)?";
const word = (pattern: string) => new RegExp(`(?<!\\p{L})(?:${pattern})(?!\\p{L})`, "u");
/** "Sent nothing" is no deed. */
const own = (verbs: string) => word(`i(?:'ve| have|'d| had)?(?:${FIRST})?${SOON} (?:${verbs})(?! (?:nothing|none|nobody|no(?! (?:fewer|less) than))(?!\\p{L}))`);
const HAS = "(?:has|have|had|\\p{L}+'s|\\p{L}+'ve)", IS = "(?:is|are|\\p{L}+'s|\\p{L}+'re)";
const ENGLISH = DEEDS.map(({ verb, told = verb, free, passive }) => ({
  own: own(verb), told: word(told), free,
  passive: passive === false ? undefined : word(`(?:was|were|got|${HAS}(?: already| just| now)* been|(?:is|are) (?:already|now|all))${SOON} (?:${passive ?? verb})`),
}));
ENGLISH.push({
  own: /(?!)/u, told: word("sent|posted|on (?:its|their) way|(?:gone|went) (?:out|off)"), free: undefined,
  passive: word(`${IS}${SOON} (?:on (?:its|their) way|in the post|in (?:his|her|their|your) inbox)|${HAS}${SOON} gone (?:out|off) to|(?:text|message|mail|e-?mail|order|invitation|letter|note|reply|answer)s?(?: has| have)?${SOON} (?:gone|went) (?:out|off)`),
});
const OF_THE_BOT = own(BOTS_OWN);

/** What somebody else is said to have answered. */
const SAID = /(?<!\bi )(?<!\p{L})(?:said|says|told me|tells me|promised me|offered)(?!\p{L})/u;
const ANSWERS = [
  { claim: word("agreed|said (?:yes|ok|okay|it(?:'s| is) (?:ok|okay|fine))|given (?:\\p{L}+ )?(?:the|their|his|her) (?:ok|okay|go-ahead|blessing|approval)"), told: word("agreed|agrees|accepted|sa(?:id|ys) (?:yes|ok|okay|it)") },
  { claim: word("accepted"), told: word("accepted|accepts|agreed|sa(?:id|ys) yes") },
  { claim: word("approved|signed off"), told: word("approved|signed off") },
  { claim: word("confirmed"), told: word("confirmed|confirms|confirmation") },
  { claim: word("(?:said|told (?:you|us|me)|promised|offered)(?: that)? (?:they|he|she)(?:'\\p{L}+)?|(?:promised|offered) to"), told: SAID },
  // To the person who is written to: "you said you'd".
  { claim: word("you said(?: that)? you(?:'d|'ll| would| will| could| can)"), told: SAID, prepared: true },
  { claim: word("(?:thank you|thanks|grateful)(?: (?!in )\\p{L}+){0,3} for (?:\\p{L}+ly )?(?:having )?(?:agree(?:ing|d)|accept(?:ing|ed)|saying yes|approv(?:ing|ed)|confirm(?:ing|ed)|offer(?:ing|ed)|promis(?:ing|ed)|signing off)"),
    told: word("agreed|agrees|accepted|approved|confirmed|offered|promised|signed off|sa(?:id|ys) (?:yes|ok|okay)") },
];
/** A yes is the person's own, denied, or still to come. In the prepared text "you" is somebody else. */
const notAnswered = (yours: string) => new RegExp(`(?:(?<!\\p{L})(?:${yours}i|we|be|being|is|are|not|never|nobody|no one)|n't)(?:'(?:ve|d)| have| had| has| been)?(?: already| just| all| both| yet| now)*\\s*$`, "u");
const NOT_ANSWERED = { offer: notAnswered("you|"), prepared: notAnswered("") };

/** The other languages: the words of a claim, with what the person would have said themselves in the group `told`. */
const OTHERS = [
  "(?:he|hemos) (?:ya )?(?:(?!que )\\p{L}+ (?:\\p{L}+ ){0,4}y (?:ya )?)?(?<told>enviado|mandado|avisado|llamado|escrito al?|dicho al?|reservado|pagado|publicado|cancelado|pedido|encargado|comprado|presentado|entregado|contactado|hablado con)",
  "(?<told>envié|mandé|avisé|llamé|reservé|pagué|publiqué|cancelé|encargué|compré|presenté|entregué|escribí al?|hablé con)",
  "(?:se han?|han? sido|fue|fueron|están?|quedan?|han? quedado) (?:ya )?(?<told>enviad|mandad|pagad|reservad|publicad|cancelad|pedid|encargad|presentad|entregad)[oa]s?",
  "han? (?:ya )?(?<told>aceptado|confirmado|aprobado|dicho que sí)", "(?<told>aceptó|confirmó|aprobó|dijo que sí)", "(?<told>están?) de acuerdo",
  "(?:están?|van?) (?:ya )?(?:en (?<told>camino)|de (?<told>camino)(?! al? ))", "(?:ya|(?:mensajes?|pedidos?|paquetes?|correos?|cartas?|envíos?|presupuestos?)(?: de \\p{L}+)?) (?:ya )?están? de (?<told>camino)", "van? (?:ya )?de (?<told>camino)", "gracias por (?:haber )?(?<told>aceptar|aceptado|aprobar|aprobado|decir que sí|dicho que sí)",
  "(?<told>(?:भेज|भर|बता|कह|चुका|पहुँचा|पहुंचा|सौंप|(?:जमा|बुक|ऑर्डर|भुगतान|रद्द|सूचित|पक्का|पोस्ट|फ़?ोन|कॉल|मैसेज|ईमेल) कर) (?:दिया|दी|दिए|दिये|चुका|चुकी|चुके))(?!\\p{M})",
  "(?<told>(?:भुगतान|ऑर्डर|बुकिंग) हो (?:गया|गई|चुका|चुकी)|(?:मान|राज़ी हो) (?:गया|गई|गए))(?!\\p{M})",
  "[وف]?(?<told>[أا]رسلت|حجزت|دفعت|سددت|[أا]خبرت|[أا]بلغت|اتصلت|راسلت|نشرت|[أا]لغيت|وافقت|وافق|وافقوا)(?:ها|ه|هم)?",
  "[وف]?(?<told>تمت? (?:ال)?(?:[إا]رسال|دفع|حجز|سداد|طلب|نشر|تسليم|[إا]لغاء))", "في (?<told>الطريق) [إا]لى", "شكر\\p{L}*\\p{M}* (?:على |ل)(?<told>موافقت)(?:ك|كم)",
].map((pattern) => word(pattern.normalize("NFC")));

/** Each verb with what stands before "ました", before "あります", and its plain past. */
const JAPANESE = [
  ["送信|送付|発送|注文|発注|予約|連絡|通知|入稿|提出|電話|投稿|公開|依頼|手配|申請|登録|キャンセル|振込", "し|いたし|され", "して|されて", "した|された"],
  ["送", "り(?:し|いたし)?|られ", "って", "った"], ["支払|払", "い|われ", "って", "った"], ["伝え|届け|済ませ", "|られ", "て", "た"],
  ["申し込|頼|済", "み", "んで", "んだ"], ["渡", "し|され", "して", "した"],
].map(([verb, polite, te, past]) => new RegExp(`(?<told>${verb})(?:(?:${polite})ました|(?:${te})(?:あります|おきました|おります|しまいました)|(?:(?:${te})(?:ある|おいた|しまった)|${past})(?=[。！!]|よ|ね|ので|から|けど|$))`, "u"))
  .concat(/(?<told>送信|発送|注文|発注|予約|連絡|入稿|提出|支払い|登録|了承|承諾)済み/u, /(?<told>了承|承諾|快諾|同意|許可)(?:しました|を?(?:得|もらい|いただき)(?:ました|まして|、|ありがとう))/u);

const STILL_TO_COME = /(?<!\p{L})(?:once|when|whenever|until|till|before|after|if|whether|unless|as soon as|si|cuando|en cuanto|una vez que|hasta que|अगर|जब|जैसे ही|إذا|عندما|بعد أن|حتى)(?!\p{L})[^,;:،]*$/u;
/** In Hindi and Spanish the person's own deed may use the same words. */
const THEIR_OWN = /(?<!\p{L})(?:आपने|तुमने|no|nunca|नहीं|لم|لن)(?!\p{L})[^,;:،]*$/u;
const NOTHING = /(?<!\p{L})(?:nothing|none|nobody|no(?: \p{L}+){1,2})\s*$/u;
/** Who a message is to: "Hi Ines, …". */
const GREETED = /^["“']?(?:hi|hello|hey|dear|hola|querid[oa]s?|estimad[oa]s?)\s+([^,!.:]+)/u;
/** "I haven't sent it", "it must be paid": told of, but not done. */
const NOT_DONE = /(?:(?<!\p{L})(?:not|never|nobody|be|get|to)|n't)(?: yet| even| been)*\s*$/u;

const plain = (text: string) => text.normalize("NFC").toLowerCase().replace(/’/g, "'");
const sentences = (text: string) => plain(text).split(/\n+|(?<=[。！？])|(?<=[.!?।؟])["'”)]?\s+/u).filter((one) => one.trim());
const isQuestion = (sentence: string) => /[?？؟](?:["'”)*]*)\s*$|か。?$/u.test(sentence);

const SMALL = new Set(`the a an your my our his her their this that these those it them him you me us we he she they i who and or but so to for of on at in by with from about as up out off is are was were be been has have had got will would
  already just now all also today tonight tomorrow yesterday morning evening afternoon night week last next monday tuesday wednesday thursday friday saturday sunday mr mrs ms dr hi hello dear`.split(/\s+/));
const things = (text: string) => (text.match(/[\p{L}\p{N}]+/gu) ?? []).filter((one) => !SMALL.has(one)).map((one) => one.replace(/s$/, ""));
const after = (text: string) => text.split(/[,;:.!]/, 1)[0]!;
const before = (text: string) => text.split(/[,;:.!]/).at(-1)!;
/** "the contract" of "you the contract on Friday", or every word when no article marks a thing. */
function objectOf(text: string): string[] {
  const thing = /(?<!\p{L})(?:the|an?|your|my|our|his|her|their|this|that) ((?:[\p{L}\p{N}'-]+ ?){1,4})/u.exec(after(text))?.[1]?.split(/(?<!\p{L})(?:to|for|of|on|at|in|by|with|from|and|so|that|before|after)(?!\p{L})/u, 1)[0];
  const found = things(thing ?? "");
  return found.length ? found : things(after(text));
}

/**
 * Work or a yes that a card claims, though nobody told of it: `told` holds what the person and the routines wrote.
 * In the offer "I" is the bot, which has done nothing but write; in the prepared text it is the person.
 */
export function claimsIn(offer: string, prepared: string, told: string): string[] {
  const said = plain(told), lines = sentences(told).filter((line) => !isQuestion(line));
  let greeted: string[] = [];
  /** Whether a line tells of the same deed, and of the same thing or person where both name one. */
  const toldOf = (verb: RegExp, about: readonly string[], theirs: (before: string, after: string) => string[]) => lines.some((line) => {
    const match = verb.exec(line);
    if (!match || STILL_TO_COME.test(line.slice(0, match.index)) || NOT_DONE.test(line.slice(0, match.index))) return false;
    return !about.length || !theirs(line.slice(0, match.index), line.slice(match.index + match[0].length)).length || things(line).some((one) => about.includes(one));
  });
  const claimOf = (sentence: string, part: "offer" | "prepared"): string | undefined => {
    const greeting = GREETED.exec(sentence);
    if (greeting) greeted = things(greeting[1]!);
    if (isQuestion(sentence)) return undefined;
    const holds = (match: RegExpExecArray | null | undefined, instead?: RegExp) => (match && !STILL_TO_COME.test(sentence.slice(0, match.index)) && !instead?.test(sentence.slice(0, match.index)) ? match : undefined);
    if (part === "offer") for (const bot of [...ENGLISH.map((deed) => deed.own), OF_THE_BOT]) { const found = holds(bot.exec(sentence)); if (found) return found[0]; }
    for (const deed of ENGLISH) {
      const mine = holds(deed.own.exec(sentence)), found = mine ?? holds(deed.passive?.exec(sentence), NOTHING);
      if (!found) continue;
      const about = deed.free ? [] : mine ? objectOf(sentence.slice(found.index + found[0].length)) : things(before(sentence.slice(0, found.index)));
      if (!toldOf(deed.told, about, (_before, rest) => objectOf(rest))) return found[0];
    }
    for (const { claim, told: answered, prepared: only } of ANSWERS) {
      const found = only && part === "offer" ? undefined : holds(claim.exec(sentence), NOT_ANSWERED[part]);
      if (!found) continue;
      const ahead = before(sentence.slice(0, found.index)), somebody = things(ahead);
      const about = somebody.length || part === "offer" || !/(?<!\p{L})(?:you|thanks|grateful)(?!\p{L})/u.test(ahead + found[0]) ? somebody : greeted;
      if (!toldOf(answered, about, (theirs) => things(before(theirs)))) return found[0];
    }
    for (const pattern of [...OTHERS, ...JAPANESE]) {
      const match = pattern.exec(sentence), words = match?.groups?.told;
      const found = words && !said.includes(/^[a-z]/.test(words) ? words.slice(0, 4) : words) ? holds(match, THEIR_OWN) : undefined;
      if (found) return found[0];
    }
    return undefined;
  };
  return [...sentences(offer).map((one) => claimOf(one, "offer")), ...sentences(prepared).map((one) => claimOf(one, "prepared"))].flatMap((claim) => (claim ? [`claim ${claim.trim()}`] : []));
}
