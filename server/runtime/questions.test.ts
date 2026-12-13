import { describe, expect, it } from "vitest";
import { outwardChoice, outwardOnly, personOnly } from "./questions.ts";

describe("personOnly", () => {
  it("knows which of the person's own accounts, mailboxes or logins to use is theirs to say, in English and German", () => {
    for (const question of [
      // As a bot asked it on a real day, and a teammate answered it for the person.
      "Which email account should be connected — Gmail (person@example.test) or another provider?",
      "Which of your accounts should I send from?",
      "Which mailbox do you mean, the office one or the shop?",
      "Which login should I use for the supplier portal?",
      "Which Gmail or Outlook account should I send from?",
      "Should I wire the money?",
      "Should I transfer the funds to the supplier?",
      "Welches E-Mail-Konto soll ich verbinden?",
      "Welches Postfach meinst du?",
      "Welchen Login soll ich für das Portal nehmen?",
    ]) expect(personOnly(question), question).toBe(true);
  });

  it("leaves to a bot what it can decide", () => {
    for (const question of ["CSV or Excel?", "Which region should I deploy to?", "Which format should the report use?", "Welche Formulierung?",
      "Which section of the account statement should I summarise first?", "Welchen Teil des Kontoauszugs soll ich zusammenfassen?"]) expect(personOnly(question), question).toBe(false);
  });
});

describe("outwardOnly", () => {
  it("knows what only the person may authorize below Full access: making private material public, or reaching someone outside the app", () => {
    for (const question of [
      "May I publish this private report to our public website?",
      "Soll ich den Bericht auf unserer öffentlichen Webseite veröffentlichen?",
      "Should I send the invoice to the client now?",
      "Darf ich die Rechnung an den Kunden schicken?",
      "Do you want me to post the announcement on X?",
      "Can I email the whole customer list?",
      "Which message should I reply with?",
      "Would you like me to email the client?",
      "Would it be okay if I send the report?",
      "Want me to post this on X?",
      "Should I call the client?",
      "Should I call the IT department?",
      "Should I call IT?",
      "Should I call IT support?",
      "Should I call the it team?",
      "Should I call it support?",
      "Should I, after checking the final figures with the finance team and confirming the address with our contact, send the report to the client?",
      "Should I, after reviewing example.com, send the report to the client?",
      "Should I, e.g. the quarterly figures, send the report to the client?",
      "Soll ich den Bericht, z. B. den Quartalsbericht, an den Kunden senden?",
    ]) expect(outwardOnly(question), question).toBe(true);
  });

  it("leaves to a bot what it settles for itself", () => {
    for (const question of ["CSV or Excel?", "Which region should I deploy to?", "Which format should the report use?",
      "Welche Formulierung soll der Abschlusstext bekommen?", "Which section of the account statement should I summarise first?",
      "Should I continue with the next section?", "Should I call the API?",
      "Should I call the IT API?",
      "What should I call it?",
      "Should I call it done?",
      "The report is ready to send; CSV or Excel?", "Before I email the client, CSV or Excel?",
      "Should I use CSV. Send the report by email.", "Soll ich CSV nehmen. Den Bericht an den Kunden senden."]) expect(outwardOnly(question), question).toBe(false);
  });
});

describe("outwardChoice", () => {
  it("knows an option that names an outward action, however it is worded", () => {
    for (const option of [
      "Send the report by email",
      "Email the client",
      "Call the client",
      "Call customer service",
      "Call the IT department",
      "Call IT",
      "Call IT desk",
      "Call it team",
      "Make a phone call",
      "Yes, send it",
      "Publish the private report",
      "Post the announcement on X",
      "Bericht an den Kunden senden",
    ]) expect(outwardChoice(option), option).toBe(true);
  });

  it("leaves to a bot the ordinary choices it settles for itself", () => {
    for (const option of ["CSV", "Excel", "One row per line", "Keep it local", "Blue", "Green", "Yes", "No",
      "Deploy to staging", "Use the default", "Call the API", "Call the helper function", "Make an API call", "Call it done", "Call It Done", "What should I call it?", "Welche Formulierung?"]) expect(outwardChoice(option), option).toBe(false);
  });
});
