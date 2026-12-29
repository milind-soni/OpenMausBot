// REPLACE THIS FILE. It stands in for the product you already have: who is signed in, which records they may open and
// what the bot is told about a record. Each function may be async. The stand-in has no passwords: whoever opens the page
// picks a person. So while `standIn` is true, server.mjs listens only on this computer and refuses what most proxies and
// tunnels pass on. It cannot recognise all of them: put none in front of it before your own sign-in is here.
import { randomUUID } from "node:crypto";

/** Leave this out of your own version once `signedInUser` checks a real session. */
export const standIn = true;

// `tenant` is the customer someone belongs to, as you named it with `platform provision --tenant`. Ids are text of up to
// 128 letters, digits and _ . : @ / - as in your database. An email address with a + in it is refused.
const users = [
  { id: "user-asha", tenant: "north", name: "Asha", records: ["enquiry-41", "enquiry-42"] },
  { id: "user-ben", tenant: "north", name: "Ben", records: ["enquiry-41"] },
];
const records = [
  { id: "enquiry-41", title: "Enquiry 41: estate car", facts: ["Budget: 18,000", "Wants: automatic, under 60,000 km", "Test drive: not booked"] },
  { id: "enquiry-42", title: "Enquiry 42: trade-in", facts: ["Car offered: 2019 hatchback", "Mileage: 71,000 km", "Valuation: 7,400, not sent yet"] },
];
const signIns = new Map();
const cookie = (req) => /(?:^|;\s*)example_session=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];

/** The person this request comes from, with `id`, `tenant` and `name`, or undefined. Use your own session here, never a
 * name or id the browser sends. */
export function signedInUser(req) {
  return signIns.get(cookie(req));
}

/** Ends that person's session in your product. */
export function signOut(req, res) {
  signIns.delete(cookie(req));
  res.setHeader("set-cookie", "example_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
}

/** Where people sign in to your product. The page links to it when nobody is signed in; the stand-in shows names instead. */
export const signInPage = "https://your-product.example/sign-in";

/** The record, only if this user may open it. */
export function recordFor(user, id) {
  return user.records.includes(id) ? records.find((record) => record.id === id) : undefined;
}

export const recordsFor = (user) => user.records.map((id) => recordFor(user, id));

/** The bot sees this text and nothing else about your user or the record, so only put in what this user may see. */
export function promptFor(user, record, question) {
  return `${user.name} is looking at ${record.title}.\nFacts from our system:\n${record.facts.map((fact) => `- ${fact}`).join("\n")}\n\n${user.name} asks:\n${question}`;
}

// The rest is only for the stand-in sign-in.
export const people = users.map(({ id, name }) => ({ id, name }));

export function signIn(res, id) {
  const user = users.find((entry) => entry.id === id);
  if (!user) return false;
  const session = randomUUID();
  signIns.set(session, user);
  res.setHeader("set-cookie", `example_session=${session}; HttpOnly; SameSite=Strict; Path=/`);
  return true;
}
