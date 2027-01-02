import { describe, expect, it } from "vitest";
import { maySecretAnswer } from "./secret-answer";

const asks = (question: string, text: string, over: { header?: string; subtitle?: string } = {}) =>
  maySecretAnswer({ question, header: over.header }, over.subtitle ? { title: "Form", subtitle: over.subtitle, options: [], tool: "mcp__jira" } : undefined, text);

describe("maySecretAnswer", () => {
  it.each([
    "What is the password for the router?", "Which passcode opens the door?", "Paste your API key", "What is the client secret?", "Enter your credentials",
    "What is the verification code?", "Which 6-digit code did you get?", "What is the login code?", "Wie lautet das Passwort?", "Wie lauten die Zugangsdaten?",
    "What is your recovery phrase?", "Enter your seed phrase", "What is your mnemonic?", "Your wallet backup words?", "Type the 12-word phrase", "Enter your recovery wordlist", "Enter your product key", "What is the serial number of your licence?", "Enter the code sent to your phone", "What is the code we just texted you?", "What is the PIN?", "Your social security number?", "Which card number should I use?",
    "Wie lautet deine Seed-Phrase?", "Wie lautet die Wiederherstellungsphrase?", "¿Cuál es tu frase de recuperación?", "Quelle est ta phrase de récupération ?", "Qual è la frase di recupero?", "Wat is je herstelzin?", "Какая у тебя сид-фраза?", "你的助记词是什么？", "リカバリーフレーズは？", "복구 구문이 무엇인가요?",
    "¿Cuál es la contraseña?", "Quel est le mot de passe ?", "Какой пароль?", "密码是什么？", "パスワードは？", "비밀번호가 무엇인가요?",
  ])("keeps no answer to: %s", (question) => {
    expect(asks(question, "the one we always use at home")).toBe(true);
  });

  it.each(["What is the code?", "Which key should I use?", "How do I sign in?", "Какой код?", "Quelle est la clé ?"])("keeps no short or numbered answer to: %s", (question) => {
    expect(asks(question, "hunter two")).toBe(true);
    for (const number of ["482913", "٤٨٢٩١٣", "४८२९१३", "４８２９１３"]) expect(asks(question, `it is the number ${number} I think`)).toBe(true);
  });

  it("goes by the header and by what an MCP form is for", () => {
    expect(asks("Value", "blue horse", { header: "Password" })).toBe(true);
    expect(asks("Value", "blue horse", { subtitle: "Jira needs your password" })).toBe(true);
    expect(asks("Value", "blue horse")).toBe(false);
  });

  it("keeps no text that is a key by its looks, whatever was asked", () => {
    expect(asks("Anything else?", "use ghp_abcdefghijklmnopqrstuvwxyz0123456789 for it")).toBe(true);
  });

  it("leaves plain answers alone", () => {
    expect(asks("What should the agenda cover?", "The roadmap first, then 1 hour on hiring.")).toBe(false);
    expect(asks("Which code style should the project use?", "The one from our other project, please.")).toBe(false);
    expect(asks("Which phrase should the headline use?", "Plain words win, every single time.")).toBe(false);
    expect(asks("How many words should the backup page have?", "About 200, so that it fits on one screen.")).toBe(false);
    expect(asks("How should we restore WordPress?", "From last night's copy, then update the plugins.")).toBe(false);
    expect(asks("What should the secretary do?", "Book the room and call Ana.")).toBe(false);
    expect(asks("Which product keywords should we use?", "Fast, simple and made for teams.")).toBe(false);
    expect(asks("Who takes care of security at the event?", "Cy, with two people from the venue.")).toBe(false);
    expect(asks("What are the key points?", "Price, then how long it takes, then who does it.")).toBe(false);
    expect(asks("What is the password?", "")).toBe(false);
  });
});
