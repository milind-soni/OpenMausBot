// REPLACE THIS FILE. It stands in for the product you already have: who is signed in, which records they may open and
// what the bot is told about a record. It has no passwords: whoever opens the page picks a person. While `standIn` is
// true, server.mjs refuses to listen anywhere but this computer and answers only requests addressed to it.
import { randomUUID } from "node:crypto";

/** Leave this out of your own version once `signedInUser` checks a real session. */
export const standIn = true;

const users = [
  { id: "user-asha", name: "Asha", records: ["enquiry-41", "enquiry-42"] },
  { id: "user-ben", name: "Ben", records: ["enquiry-41"] },
];
const records = [
  { id: "enquiry-41", title: "Enquiry 41: estate car", facts: ["Budget: 18,000", "Wants: automatic, under 60,000 km", "Test drive: not booked"] },
  { id: "enquiry-42", title: "Enquiry 42: trade-in", facts: ["Car offered: 2019 hatchback", "Mileage: 71,000 km", "Valuation: 7,400, not sent yet"] },
];
const signIns = new Map();
const cookie = (req) => /(?:^|;\s*)example_session=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];

/** The person this request comes from, or undefined. Use your own session here, never a name or id the browser sends. */
export function signedInUser(req) {
  return signIns.get(cookie(req));
}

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

export function signOut(req, res) {
  signIns.delete(cookie(req));
  res.setHeader("set-cookie", "example_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
}
