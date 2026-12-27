import { byLanguage } from "./language.ts";
import { greetingName } from "../shared/greeting-name.ts";

type Greeting = (name: string, person?: string) => string;

/** The first bot's seeded line is created by the server before the UI exists. */
const GREETINGS: { en: Greeting } & Record<string, Greeting> = {
  en: (name, person) => `Hi${person ? ` ${person}` : ""}, I'm ${name}. What would you like me to do?`,
  es: (name, person) => `Hola${person ? ` ${person}` : ""}, soy ${name}. ¿Qué te gustaría que hiciera?`,
  "pt-br": (name, person) => `Oi${person ? ` ${person}` : ""}, eu sou ${name}. O que você gostaria que eu fizesse?`,
  ko: (name, person) => `안녕하세요${person ? `, ${person}님` : ""}. 저는 ${name}입니다. 무엇을 도와드릴까요?`,
  "zh-tw": (name, person) => `嗨${person ? ` ${person}` : ""}，我是 ${name}。你想要我幫你做什麼？`,
  zh: (name, person) => `你好${person ? ` ${person}` : ""}，我是 ${name}。你希望我帮你做什么？`,
  it: (name, person) => `Ciao${person ? ` ${person}` : ""}, sono ${name}. Cosa vorresti che facessi?`,
};

type MakerGreeting = { own(name: string): string; team(name: string): string };

/** What a new team bot says to the person who made it. The answer gives the bot its job. */
const MAKER_GREETINGS: { en: MakerGreeting } & Record<string, MakerGreeting> = {
  en: {
    own: (name) => `Hi, I'm ${name}. What should I help you with? A sentence is plenty, for example 'sort my inbox every morning' or 'keep track of my receipts'.`,
    team: (name) => `Hi, I'm ${name}, your team's new bot. What should I help the team with? A sentence is plenty, for example 'answer questions about holidays and expenses' or 'sum up our customer calls every Friday'.`,
  },
  es: {
    own: (name) => `Hola, soy ${name}. ¿En qué te ayudo? Basta con una frase, por ejemplo «ordena mi correo cada mañana» o «lleva la cuenta de mis recibos».`,
    team: (name) => `Hola, soy ${name}, el nuevo bot de tu equipo. ¿En qué ayudo al equipo? Basta con una frase, por ejemplo «responde preguntas sobre vacaciones y gastos» o «resume nuestras llamadas con clientes cada viernes».`,
  },
  "pt-br": {
    own: (name) => `Oi, eu sou ${name}. Em que posso ajudar você? Uma frase basta, por exemplo “organize meu e-mail toda manhã” ou “controle meus recibos”.`,
    team: (name) => `Oi, eu sou ${name}, o novo bot da sua equipe. Em que posso ajudar a equipe? Uma frase basta, por exemplo “responda perguntas sobre férias e despesas” ou “resuma nossas ligações com clientes toda sexta”.`,
  },
  ko: {
    own: (name) => `안녕하세요. 저는 ${name}입니다. 무엇을 도와드릴까요? 한 문장이면 충분해요. 예: '매일 아침 받은편지함 정리해 줘', '내 영수증 관리해 줘'.`,
    team: (name) => `안녕하세요. 저는 팀의 새 봇 ${name}입니다. 팀을 위해 무엇을 도와드릴까요? 한 문장이면 충분해요. 예: '휴가와 경비 질문에 답해 줘', '매주 금요일 고객 통화를 요약해 줘'.`,
  },
  "zh-tw": {
    own: (name) => `嗨，我是 ${name}。我可以幫你做什麼？一句話就夠了，例如「每天早上整理我的收件匣」或「幫我記錄收據」。`,
    team: (name) => `嗨，我是 ${name}，你們團隊的新機器人。我可以幫團隊做什麼？一句話就夠了，例如「回答休假和報帳的問題」或「每週五整理客戶通話重點」。`,
  },
  zh: {
    own: (name) => `你好，我是 ${name}。我可以帮你做什么？一句话就够了，例如“每天早上整理我的收件箱”或“帮我记录收据”。`,
    team: (name) => `你好，我是 ${name}，你们团队的新机器人。我可以帮团队做什么？一句话就够了，例如“回答休假和报销的问题”或“每周五总结客户通话”。`,
  },
  it: {
    own: (name) => `Ciao, sono ${name}. In cosa posso aiutarti? Basta una frase, per esempio «ordina la mia posta ogni mattina» o «tieni traccia delle mie ricevute».`,
    team: (name) => `Ciao, sono ${name}, il nuovo bot del tuo team. In cosa posso aiutare il team? Basta una frase, per esempio «rispondi alle domande su ferie e spese» o «riassumi le chiamate con i clienti ogni venerdì».`,
  },
};

export function makerGreeting(name: string, team: boolean, language?: string): string {
  const said = byLanguage(MAKER_GREETINGS, language);
  return team ? said.team(name) : said.own(name);
}

/** What the bot says the moment Set me up is pressed: no model is asked, so it is written here. */
const SETUP_REQUEST_LINES: { en: string } & Record<string, string> = {
  en: "Great. Tell me what you'd like help with, in your own words, and I'll set myself up for it. For example: \"sort my inbox every morning\" or \"research our competitors every week\".",
  es: "Genial. Cuéntame con tus propias palabras en qué te gustaría que te ayude y me prepararé para ello. Por ejemplo: \"ordena mi bandeja de entrada cada mañana\" o \"investiga a nuestros competidores cada semana\".",
  "pt-br": "Ótimo. Me conte com suas palavras em que você gostaria de ajuda e eu me preparo para isso. Por exemplo: \"organize minha caixa de entrada toda manhã\" ou \"pesquise nossos concorrentes toda semana\".",
  ko: "좋아요. 도움이 필요한 일을 편하게 말씀해 주시면 거기에 맞게 제가 설정할게요. 예: \"매일 아침 받은편지함 정리해 줘\", \"매주 경쟁사 조사해 줘\".",
  "zh-tw": "好的。用你自己的話告訴我想要幫忙的事，我會照著設定好自己。例如：「每天早上整理我的收件匣」或「每週研究我們的競爭對手」。",
  zh: "好的。用你自己的话告诉我需要帮忙的事，我会照此设置好自己。例如：“每天早上整理我的收件箱”或“每周调研我们的竞争对手”。",
  it: "Perfetto. Dimmi con parole tue in cosa vorresti aiuto e mi configurerò di conseguenza. Per esempio: «ordina la mia posta in arrivo ogni mattina» o «studia i nostri concorrenti ogni settimana».",
};

/** The answers a blank bot's greeting offers on its setup card. Picking one sets the bot up for its words, as
 * `/setup <words>` would; the client sends the words, never a position, so these may change freely. */
const SETUP_CHOICES: { en: readonly string[] } & Record<string, readonly string[]> = {
  en: ["Research and digging into topics", "Keeping an eye on things for me", "Email, calendar and messages",
    "Bookings, shopping and errands", "Data, spreadsheets and reports"],
  es: ["Investigar y profundizar en temas", "Estar pendiente de cosas por mí", "Correo, calendario y mensajes",
    "Reservas, compras y recados", "Datos, hojas de cálculo e informes"],
  "pt-br": ["Pesquisar e aprofundar temas", "Ficar de olho nas coisas para mim", "E-mail, agenda e mensagens",
    "Reservas, compras e tarefas", "Dados, planilhas e relatórios"],
  ko: ["리서치와 주제 깊이 파고들기", "이것저것 지켜보기", "이메일, 캘린더, 메시지",
    "예약, 쇼핑, 심부름", "데이터, 스프레드시트, 보고서"],
  "zh-tw": ["研究與深入探討主題", "幫我留意各種事情", "電子郵件、行事曆和訊息",
    "預約、購物和跑腿", "資料、試算表和報告"],
  zh: ["研究和深入探讨主题", "帮我留意各种事情", "电子邮件、日历和消息",
    "预订、购物和跑腿", "数据、电子表格和报告"],
  it: ["Ricerca e approfondimento di argomenti", "Tenere d'occhio le cose per me", "Email, calendario e messaggi",
    "Prenotazioni, acquisti e commissioni", "Dati, fogli di calcolo e report"],
};

export function setupChoices(language?: string): string[] {
  return [...byLanguage(SETUP_CHOICES, language)];
}

/** The fixed answers exist in this language, not only the English stand-in. */
export function hasSetupChoices(language?: string): boolean {
  return byLanguage(SETUP_CHOICES, language) !== SETUP_CHOICES.en || /^en(?:-|$)/i.test(language?.trim() || "en");
}

/** `person`: the name the person gave, greeted by greetingName; absent or blank, the greeting names no one. */
export function initialGreeting(name: string, language?: string, person?: string): string {
  return byLanguage(GREETINGS, language)(name, greetingName(person) || undefined);
}

export function setupRequestLine(language?: string): string {
  return byLanguage(SETUP_REQUEST_LINES, language);
}

/** The seeded message; a function language is read now, so a language changed in Settings reaches the next new bot.
 * `offerSetup`: the bot has no role or instructions yet, so its greeting carries the setup card and its answers. */
export function initialGreetingMessage(name: string, language: string | (() => string), offerSetup = false, person?: string) {
  const spoken = typeof language === "function" ? language() : language;
  const text = initialGreeting(name, spoken, person);
  return { role: "bot", kind: "text", text, ...(offerSetup ? { setupOffer: true as const, setupChoices: setupChoices(spoken) } : {}) } as const;
}
