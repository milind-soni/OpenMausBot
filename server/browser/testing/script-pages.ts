// Pages and the form task the browser script's real-browser suites run on both engines.

export const FORM_PAGE = `<!doctype html><meta charset="utf-8"><title>Sign up</title><link rel="icon" href="data:,"><h1>Sign up</h1><p>Some intro text that is not interactive.</p>
<form action="/done" method="get"><label>Name <input id="name" name="name"></label><label>Email <input id="email" name="email" type="email"></label>
<label>Plan <select id="plan" name="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
<label><input id="terms" name="terms" type="checkbox"> I agree</label><button id="go" type="submit">Create account</button></form><a href="/done">Skip</a>`;

const escaped = (value: string | null) => (value ?? "").replace(/[&<>"]/gu, (char) => `&#${char.charCodeAt(0)};`);

export const DONE_PAGE = (url: URL) => `<!doctype html><meta charset="utf-8"><title>Done</title><link rel="icon" href="data:,"><h1>Welcome</h1>
<p id="who">${["name", "email", "plan", "terms"].map((key) => escaped(url.searchParams.get(key))).join(" / ")}</p><button onclick="document.querySelector('#who').textContent = 'continued'">Continue</button>`;

/** An article: mostly text, with a heading and a link in each section. */
export const ARTICLE_PAGE = `<!doctype html><meta charset="utf-8"><title>Article</title><link rel="icon" href="data:,"><h1>Article</h1>${Array.from({ length: 12 }, (_, section) =>
  `<h2>Section ${section + 1}</h2>${Array.from({ length: 4 }, (_, paragraph) => `<p>Paragraph ${paragraph + 1} of section ${section + 1}. ${"The quick brown fox jumps over the lazy dog. ".repeat(6)}</p>`).join("")}<p>See <a href="#ref-${section + 1}">Reference ${section + 1}</a>.</p>`).join("")}`;

/** A table over three pages, the row wanted on the last; each page's Next link has a hidden twin before it. */
export const ROWS_PAGE = (url: URL) => {
  const page = Number(url.searchParams.get("page") ?? "1");
  const names = [["Ada Lovelace", "Alan Turing"], ["Barbara Liskov", "Edsger Dijkstra"], ["Grace Hopper", "Ken Thompson"]][page - 1] ?? [];
  return `<!doctype html><meta charset="utf-8"><title>Rows ${page}</title><link rel="icon" href="data:,"><h1>People, page ${page}</h1>
<table>${names.map((name, index) => `<tr><td>${name}</td><td>ID-${page}${index}</td></tr>`).join("")}</table>
<nav><a href="/rows?page=99" style="display: none">Next</a>${page < 3 ? `<a href="/rows?page=${page + 1}">Next</a>` : ""}</nav>`;
};

/** A link to a page that answers late and whose image keeps it loading longer still. */
export const SLOW_LINK_PAGE = `<!doctype html><meta charset="utf-8"><title>Start</title><link rel="icon" href="data:,"><h1>Start</h1><a href="/slow-page">Slow page</a>`;
export const SLOW_PAGE = `<!doctype html><meta charset="utf-8"><title>Slow</title><link rel="icon" href="data:,"><h1>Slow page</h1><img src="/slow.gif" alt="late">`;
export const SLOW_GIF = Buffer.from("R0lGODlhAQABAAAAACw=", "base64");

/** A page whose tree is larger than one browser answer holds, so the runtime cuts it. */
export const BIG_PAGE = `<!doctype html><meta charset="utf-8"><title>Big</title><link rel="icon" href="data:,"><h1>Big</h1>${Array.from({ length: 1_500 }, (_, index) => `<p><a href="#n${index}">Footnote link number ${index}</a></p>`).join("")}`;

type Fixtures = { page(path: string, html: string): string; route(path: string, route: unknown): string };

/** Every page both engines' suites run on. */
export function scriptFixtures(fx: Fixtures): void {
  fx.page("/form", FORM_PAGE);
  fx.page("/article", ARTICLE_PAGE);
  fx.page("/big", BIG_PAGE);
  fx.page("/slow-start", SLOW_LINK_PAGE);
  fx.route("/done", (_request: unknown, url: URL) => ({ body: DONE_PAGE(url) }));
  fx.route("/rows", (_request: unknown, url: URL) => ({ body: ROWS_PAGE(url) }));
  fx.route("/slow-page", { body: SLOW_PAGE, delayMs: 600 });
  fx.route("/slow.gif", { body: SLOW_GIF, type: "image/gif", delayMs: 1_500 });
}

/** The task as one script: open, two fields, a select, a checkbox, a submit that navigates (and is waited for by the
 * click itself), and a value read. */
export const formScript = (url: string) => `await page.open(${JSON.stringify(url)});
await page.fill("#name", "Ada");
await page.fill("#email", "ada@example.com");
await page.select("#plan", "pro");
await page.check("#terms");
await page.click("text=Create account");
return { who: await page.text("#who"), title: await page.title() };`;

/** Pages through the table by the Next link's text until the row shows, then follows a link to a page still loading. */
export const pagingScript = (rows: string, slow: string, slowLink = "text=Slow page") => `await page.open(${JSON.stringify(rows)});
let row = null;
for (let i = 0; i < 5 && !row; i++) {
  row = await page.eval(\`[...document.querySelectorAll("tr")].map((r) => r.innerText.trim()).find((t) => t.includes("Grace"))\`);
  if (!row) await page.click("text=Next");
}
const heading = await page.text("h1");
await page.open(${JSON.stringify(slow)});
await page.click(${JSON.stringify(slowLink)});
return { row, heading, url: await page.url(), ready: await page.eval("document.readyState"), slow: await page.text("h1") };`;

type Calls = Array<[string, Record<string, unknown>]>;

/** The same task as a bot does it without the script tool, with the snapshot it takes after the page changed. */
export const SINGLE_CALLS = {
  chrome: (url: string): Calls => [
    ["agent_browser_open", { url }],
    ["agent_browser_fill", { selector: "#name", text: "Ada" }],
    ["agent_browser_fill", { selector: "#email", text: "ada@example.com" }],
    ["agent_browser_select", { selector: "#plan", values: ["pro"] }],
    ["agent_browser_check", { selector: "#terms" }],
    ["agent_browser_click", { selector: "#go" }],
    ["agent_browser_wait", { urlIncludes: "/done" }],
    ["agent_browser_read", { selector: "#who" }],
    ["agent_browser_snapshot", {}],
  ],
  agentBrowser: (url: string): Calls => [
    ["agent_browser_open", { url }],
    ["agent_browser_fill", { selector: "#name", text: "Ada" }],
    ["agent_browser_fill", { selector: "#email", text: "ada@example.com" }],
    ["agent_browser_select", { selector: "#plan", values: ["pro"] }],
    ["agent_browser_check", { selector: "#terms" }],
    ["agent_browser_click", { selector: "#go" }],
    ["agent_browser_wait_for_load", { state: "load" }],
    ["agent_browser_get_text", { selector: "#who" }],
    ["agent_browser_snapshot", {}],
  ],
};
