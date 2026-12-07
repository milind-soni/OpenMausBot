/** A long synthetic conversation: invented people, projects and companies, no personal data. Same seed, same turns. */

export interface Fact {
  id: string;
  /** Order the fact was first saved in, from 1. */
  order: number;
  statement: (value: string) => string;
  question: string;
  /** Values the fact may be corrected to. */
  pool: readonly string[];
  /** Every value the fact has held, oldest first. */
  values: string[];
  savedAt: number;
}

export type Turn =
  | { kind: "say"; fact: string }
  | { kind: "correct"; fact: string; value: string }
  | { kind: "ask"; fact: string; quiz: boolean }
  | { kind: "skill"; skill: string }
  | { kind: "chat"; text: string };

export interface Conversation {
  shape: ConversationShape;
  facts: Map<string, Fact>;
  turns: Turn[];
}

export interface ConversationShape {
  seed: number;
  turns: number;
  facts: number;
  corrections: number;
  /** Facts saved first: the quiz asks every one of them. */
  earlyFacts: number;
}

export const DEFAULT_SHAPE: ConversationShape = { seed: 20261207, turns: 600, facts: 260, corrections: 30, earlyFacts: 40 };

/** Installed skills; the conversation only ever runs the first four, so the last two are never used. */
export const SKILLS = ["weekly-report", "trip-planner", "expense-sheet", "meeting-notes", "invoice-check", "release-checklist"] as const;

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PEOPLE = [
  "Avery", "Bruno", "Celia", "Dario", "Elif", "Farah", "Gideon", "Hana", "Ilya", "Jonas", "Keiko", "Lorenzo", "Mirela", "Nadim",
  "Odile", "Pavel", "Quinn", "Rania", "Soren", "Talia", "Ugo", "Vesna", "Wendell", "Ximena", "Yusuf", "Zora", "Anouk", "Bastian",
  "Corin", "Delphine", "Emeka", "Fenna", "Gaspard", "Hedda", "Ines", "Joaquin", "Kalinda", "Leandro", "Marisol", "Niamh",
  "Orrin", "Priya", "Rasmus", "Sabine", "Tobias", "Ulrike", "Viggo", "Wanda", "Yannick", "Zainab",
];
const SURNAMES = ["Hale", "Moreno", "Okafor", "Lindqvist", "Brandt", "Kowal", "Achebe", "Ferreira"];
const PROJECTS = [
  "Heron", "Kestrel", "Juniper", "Basalt", "Lantern", "Marlin", "Quarry", "Saffron", "Tundra", "Willow", "Copper", "Driftwood",
  "Ember", "Fjord", "Granite", "Harbor", "Indigo", "Jasper", "Lagoon", "Meadow", "Nimbus", "Orchid", "Pebble", "Ripple",
  "Sequoia", "Thistle", "Umber", "Velvet", "Wren", "Yarrow",
];
const COMPANIES = [
  "Northwind Freight", "Bluefield Labs", "Cedar Print", "Dovetail Legal", "Eastgate Catering", "Fairmont Audio", "Glasshouse Studio",
  "Hollow Oak Bakery", "Ironbridge Insurance", "Juno Couriers", "Keystone Clean", "Lumen Signs", "Mosaic Travel", "Nettle Design",
  "Oakline Rentals", "Pinecrest IT", "Quill Accounting", "Redwood Furniture", "Silverline Telecom", "Tidewater Events",
];
const AREAS = ["billing", "the mobile app", "hiring", "security reviews", "the data warehouse", "customer onboarding", "the design system",
  "vendor contracts", "the help centre", "release notes", "the office move", "payroll questions"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const CITIES = ["Lisbon", "Tallinn", "Porto", "Ghent", "Bergen", "Lyon", "Gdansk", "Valencia", "Utrecht", "Turku", "Malmo", "Graz"];
const LUNCH = ["ramen", "falafel wraps", "a cobb salad", "dumplings", "lentil soup", "sushi", "a bean burrito", "pho"];
const ALLERGENS = ["peanuts", "shellfish", "sesame", "penicillin", "kiwi", "latex"];
const CHAT = [
  "Thanks, that helps.", "Can you tidy up the notes from today?", "Let's pick this up after lunch.", "Draft a short reply saying I will be late.",
  "Summarise where we are on the budget.", "Good morning!", "Remind me what we decided yesterday about the agenda.", "That looks right to me.",
  "Turn those bullet points into a short paragraph.", "Okay, moving on.",
];

type Rng = () => number;
type Template = Pick<Fact, "statement" | "question" | "pool">;

const pick = <T>(rng: Rng, list: readonly T[]) => list[Math.floor(rng() * list.length)]!;
const dates = (rng: Rng) => Array.from({ length: 12 }, () => `${pick(rng, MONTHS)} ${1 + Math.floor(rng() * 28)}`);

const FAMILIES: Array<{ names: readonly string[]; make: (name: string, rng: Rng) => Template }> = [
  { names: PEOPLE, make: (name) => ({ statement: (v) => `${name} on my team looks after ${v}.`, question: `What does ${name} look after on my team?`, pool: AREAS }) },
  { names: PEOPLE, make: (name, rng) => ({ statement: (v) => `${name}'s birthday is on ${v}.`, question: `When is ${name}'s birthday?`, pool: dates(rng) }) },
  { names: PROJECTS, make: (name, rng) => ({ statement: (v) => `Project ${name} ships on ${v}.`, question: `When does Project ${name} ship?`, pool: dates(rng) }) },
  { names: PROJECTS, make: (name, rng) => ({ statement: (v) => `The ${name} weekly sync is in room ${v}.`, question: `Which room is the ${name} weekly sync in?`, pool: Array.from({ length: 12 }, () => String(100 + Math.floor(rng() * 400))) }) },
  { names: PEOPLE, make: (name) => ({ statement: (v) => `${name} lives in ${v}.`, question: `Which city does ${name} live in?`, pool: CITIES }) },
  { names: PEOPLE, make: (name) => ({ statement: (v) => `${name}'s usual lunch order is ${v}.`, question: `What is ${name}'s usual lunch order?`, pool: LUNCH }) },
  { names: COMPANIES, make: (name, rng) => ({ statement: (v) => `Our contact at ${name} is ${v}.`, question: `Who is our contact at ${name}?`, pool: PEOPLE.map((person) => `${person} ${pick(rng, SURNAMES)}`) }) },
  { names: PEOPLE, make: (name) => ({ statement: (v) => `${name} is allergic to ${v}.`, question: `What is ${name} allergic to?`, pool: ALLERGENS }) },
];

export function generateConversation(shape: ConversationShape = DEFAULT_SHAPE): Conversation {
  const rng = mulberry32(shape.seed);
  const taken = new Set<string>();
  const facts = new Map<string, Fact>();
  const turns: Turn[] = [];
  const newFact = (turn: number): Fact | null => {
    for (let tries = 0; tries < 200; tries++) {
      const family = Math.floor(rng() * FAMILIES.length);
      const name = pick(rng, FAMILIES[family]!.names);
      if (taken.has(`${family}:${name}`)) continue;
      taken.add(`${family}:${name}`);
      const template = FAMILIES[family]!.make(name, rng);
      const fact: Fact = { ...template, id: `f${facts.size + 1}`, order: facts.size + 1, values: [pick(rng, template.pool)], savedAt: turn };
      facts.set(fact.id, fact);
      return fact;
    }
    return null;
  };
  const liveTurns = Math.floor(shape.turns * 0.8);
  const factEvery = liveTurns / shape.facts;
  let nextFact = 0;
  let corrections = 0;
  for (let turn = 0; turn < liveTurns; turn++) {
    if (turn >= nextFact && facts.size < shape.facts) {
      nextFact += factEvery;
      const fact = newFact(turn);
      if (fact) {
        turns.push({ kind: "say", fact: fact.id });
        continue;
      }
    }
    const roll = rng();
    const earlier = [...facts.values()].filter((fact) => turn - fact.savedAt > 40);
    const correctionDue = turn >= ((corrections + 1) * liveTurns) / (shape.corrections + 1);
    if (correctionDue && corrections < shape.corrections && earlier.length) {
      const early = earlier.filter((fact) => fact.order <= shape.earlyFacts);
      const fact = pick(rng, early.length && corrections % 2 === 0 ? early : earlier);
      const pool = fact.pool.filter((value) => !fact.values.includes(value));
      if (pool.length) {
        const value = pick(rng, pool);
        fact.values.push(value);
        corrections += 1;
        turns.push({ kind: "correct", fact: fact.id, value });
        continue;
      }
    }
    if (roll < 0.45 && facts.size) turns.push({ kind: "ask", fact: pick(rng, [...facts.keys()]), quiz: false });
    else if (roll < 0.55) turns.push({ kind: "skill", skill: pick(rng, SKILLS.slice(0, 4)) });
    else turns.push({ kind: "chat", text: pick(rng, CHAT) });
  }
  const quiz = new Set([...facts.values()].filter((fact) => fact.order <= shape.earlyFacts || fact.values.length > 1).map((fact) => fact.id));
  const rest = [...facts.keys()].filter((id) => !quiz.has(id));
  while (quiz.size < shape.turns - liveTurns && rest.length) quiz.add(rest.splice(Math.floor(rng() * rest.length), 1)[0]!);
  for (const id of quiz) turns.push({ kind: "ask", fact: id, quiz: true });
  return { shape, facts, turns };
}
