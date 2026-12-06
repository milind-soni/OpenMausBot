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

/** The task as one script: open, two fields, a select, a checkbox, a submit that navigates, and a value read. */
export const formScript = (url: string) => `await page.open(${JSON.stringify(url)});
await page.fill("#name", "Ada");
await page.fill("#email", "ada@example.com");
await page.select("#plan", "pro");
await page.check("#terms");
await page.click("#go");
await page.wait({ urlIncludes: "/done" });
return { who: await page.text("#who"), title: await page.title() };`;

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
