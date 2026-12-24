# Italian (it) style guide and glossary

This guide sets the voice, mechanics and terminology for OpenMausBot in
Italian. It extends [`localization.md`](localization.md), which covers the
catalog workflow and checks. When this guide and the English source disagree
about meaning, English wins. When they disagree about wording, this guide wins.

## Purpose and scope

The guide covers every string a person reads in Italian (`it`):

- the interface catalog, `src/locales/it.json`;
- text in the Electron shell that appears outside the window: the menu bar,
  the tray, dialogs and system notifications (`native.*`);
- server messages people see: `errorKey` and `textCode` messages carry
  parameters and an English fallback for client translation; `serverLine`
  messages arrive already localized for the person or conversation and must not
  be translated again by the client.

It does not cover bot or system prompts, tool descriptions written for models,
logs, developer or CLI errors, emails sent by the control plane, the docs site
(`apps/docs`), `companion/` or `enterprise/`. Those stay in English.

## Voice and tone

- **Speak to the person as informal `tu`.** Never use formal `Lei` or plural
  `voi` (`la vostra organizzazione`, `Muovetevi!`), and avoid impersonal
  bureaucratic phrasing (`Si prega di…`, `Premere Esc`). When the product or
  company speaks about itself, which is rare, it uses `noi` and `nostro`.
- **Be calm, direct and professional.** Write the way a competent Italian
  colleague talks. Avoid slang, filler, marketing excitement and unnecessary
  exclamation marks. Keep exclamation marks strictly to the few places English
  uses them (brief greetings such as “Ciao!” and short confirmations such as
  “Copiato!”).
- **Avoid English calques and literal machine-translation syntax.**
  - Never translate `could not` / `couldn't` as `non poteva` (“Non poteva
    caricare la storia”). Use **“Impossibile + infinito”** in short errors
    (“Impossibile caricare la cronologia.”) or **“Non è stato possibile +
    infinito”** in explanatory sentences.
  - Never translate `sign in` / `signed out` with `firmare` (“è firmato”,
    “chiede di firmare di nuovo”). Use **“Accedi”**, **“accesso effettuato”**,
    **“disconnesso”**.
  - Never translate `clear` as `chiarire` (“offre di chiarirlo”). Use
    **“cancella”**, **“svuota”** or **“reimposta”** according to context.
  - Never translate `cancel` as `cancella`: use **“annulla”** (while `delete`
    is **“elimina”**).
  - Never translate `run` as `correre` or `scappare`, `watch` (monitor) as
    `orologio`, `thread` as `filo`, `bot` as `robot`, `keys` (keyboard) as
    `chiavi`, `packaged desktop app` as `app desktop in/con pacchetto`,
    `always-on home` as `casa sempre accesa`, `helper` as `aiutante`, or
    `history` as `storia` (use `cronologia`).
- **Keep sentences short.** Split long English sentences when Italian needs
  more words. Keep one idea per sentence and lead with the action or outcome.
- **Drop possessives Italian doesn't need.** Keep `tuo` / `tua` when ownership
  matters (“La tua chiave resta su questo computer”) and drop it when context
  is already clear (“Scegli un piano” rather than “Scegli il tuo piano”).
- **Avoid anglicized verbs.** Write `eliminare`, not `deletare`;
  `reimpostare`, not `resettare`; `accedere`, not `loggarsi`; `impostare`, not
  `settare`; `aggiornare`, not `refreshare`. Everyday technical nouns used
  naturally in Italian stay in English: `AI`, `app`, `backup`, `bot`,
  `browser`, `chat`, `cloud`, `desktop`, `download`, `link`, `login`,
  `plugin`, `provider`, `skill`/`skills`, `webhook`.
- **Errors say what happened and what to do next.** Prefer “Impossibile
  {infinito}…” or “Non è stato possibile {infinito}…”, followed by the
  concrete next step. Never blame the person or expose a raw error code
  without context.

## Mechanics

### Actions and labels

- **Buttons, menu items, toggles and inline instructions use the 2nd-person
  singular imperative (`tu`):** “Salva”, “Accedi”, “Connetti al server”,
  “Crea codice di abbinamento”, “Riprova”, “Premi Esc”, “Apri Impostazioni →
  Dispositivi”. Never mix impersonal infinitives (“Premere Esc”, “Scegliere di
  nuovo”, “Aprire il filo”) with `tu`.
- **Progress states use nouns or concise forms with `…`:** “Caricamento…”,
  “Salvataggio…”, “Invio in corso…”, “{name} sta lavorando…”.
- **Use sentence case everywhere,** including titles, tabs and menus.
  Capitalize only the first word and proper names: “Modalità avanzata”,
  “Mappa del team”, “Desktop dei bot”.
- **Use lower case for months, weekdays, languages and nationalities** inside
  sentences (`dicembre`, `venerdì`, `italiano`).
- **Name controls exactly as they are labelled.** Copy that points at a
  control, page or menu uses the control's Italian label verbatim, the same
  rule `vocabulary.test.ts` and `mcp-sign-in-path.test.ts` enforce. Put a
  single label in double quotes: `Fai clic su "Accedi di nuovo"`. Write a
  navigation path with arrows and no quotes: `Apri Impostazioni → Cassaforte`
  or `App → Server MCP`. When the target UI isn't localized, such as the Admin
  console, keep its English label (`Admin → Packages`). Never leave an English
  label behind for a control that is already localized in Italian.

### Punctuation

- **Quotes:** keep the quote style already used in the catalog (`“ ”`,
  matching `en.json` and `DESIGN.md`). Avoid introducing guillemets `« »` or
  mixing quote styles inside a string, and do not modify untouched lines solely
  to swap quote characters.
- **Apostrophes:** use standard Italian elision cleanly (`l'app`, `un'azione`,
  `nell'app`, `all'accesso`; never `un app` or `la portachiavi`).
- **Ellipsis:** use the single character `…`, never `...`, with no space
  before it. Use it where English does: progress labels (“Caricamento…”),
  menu items that open a dialog (“Aggiungi un Cloud…”) and truncated examples.
- **Em dash:** avoid em dashes (`—`) in Italian copy; prefer a colon, comma,
  full stop or parentheses. In particular, the welcome flow (`onboarding.*`)
  never uses em dashes, mirroring `words.test.ts`.
- **After a colon,** continue in lower case unless a proper name or a full
  quoted label follows.
- **Keep the Unicode arrow `→`** in navigation paths, the middle dot `·` in
  compact metadata, and `⌘`, `⇧` and standard key names (`Invio` or `Enter`,
  `Shift`/`Maiusc`, `Esc`) consistent with the English key.

### Numbers, dates and units

- **Decimals take a comma and thousands take a point:** `1,5 s`, `8.000
  caratteri`, `1.440`. Version numbers, IP addresses and code keep their dots
  (`Ubuntu 24.04`, `0.1.195`). If an input field only accepts a dot, don't show
  a format it rejects; flag the field instead.
- **Put a space between a number and its unit** (`10 MB`, `5 min`, `1,5 s`),
  but not before `%` (`{percent}%`).
- **Dates and times come preformatted** in placeholders such as `{date}` and
  `{time}`. Never assemble them by hand. Write surrounding words for the
  24-hour clock and Italian order: “alle {time}”, “il {date}”, “fino al
  {date}”. If a placeholder shows an English date or AM/PM time in the Italian
  app, report a formatting bug rather than working around it in the catalog.
- **Prices come preformatted in `{price}`.** Don't add `€` or `$`. Write
  “{price}/mese, più imposte”.
- **Prefer “24 ore su 24” in prose;** `24/7` is fine in tight labels.

### Placeholders

- **Keep every `{placeholder}` exactly, including repeats.** `pnpm i18n:check`
  rejects any change. Never translate the name inside the braces.
- **Put no article before a bot's or a person's name:** “Saluta {name}”,
  “le skill di {name}”, not “del {name}” or “al {name}”. A bot can have any
  name, and an articulated preposition breaks on feminine names or vowels.
- **Products with a fixed gender take their natural article** (or none when
  idiomatic in Italian): “Claude”, “Codex”, “OpenMausBot”, “il Cloud”. Avoid
  articulated prepositions before `{engine}`, `{app}` or `{provider}` when
  possible, since values may begin with a vowel, `s+consonant`, or `z`
  (prefer “l'account di {provider}”, “il limite di {engine}” over “del
  {provider}”).
- **Keep gendered participles away from a placeholder that names a bot or
  person.** Write “{name} può iniziare a lavorare” or “Tutto pronto per {name}”
  instead of “{name} è pronto”. When agreement cannot be avoided, agree with
  the noun `bot`: “Il bot {name} è pronto”.
- **Write sentences that survive an English value.** Some parameters, such as
  `{reason}`, `{error}` and `{status}`, can arrive in English. Set them apart
  (“Motivo: {reason}”) instead of weaving them into Italian syntax.

### Grammatical gender of product nouns

Masculine: `il bot`, `il Cloud`, `MausBot Cloud`, `il desktop`, `il browser`,
`il backup`, `il fork`, `il login`, `il webhook`, `il playbook`, `il plugin`,
`il Marketplace`, `il trigger`, `il modello`, `il provider`, `il piano`,
`il server`, `il portachiavi`, `il reparto`.

Feminine: `l'app`, `l'AI`, `la chat di gruppo`, `la conversazione`,
`la skill`, `la routine`, `l'automazione`, `l'installazione`, `la VM locale`,
`la chiave API`, `la memoria`, `la chiamata`, `la sessione`, `la Cassaforte`,
`la scheda`.

Technical English nouns (`app`, `bot`, `backup`, `browser`, `chat`, `desktop`,
`file`, `link`, `login`, `plugin`, `provider`, `server`, `team`, `trigger`,
`webhook`) stay invariable in Italian plural (`i bot`, `le app`, `i file`,
`i provider`, `i plugin`, `i webhook`). For `skill`, keep `skill` invariable
in Italian prose (`la skill`, `le skill`) and `Skills` as the standalone
section/UI heading where English uses `Skills`.

## Plain words, mirrored from English

English copy follows plain-words rules enforced by `everyday-words.test.ts`,
`welcome-words.test.ts`, `words.test.ts` and `vocabulary.test.ts`. Wherever
English avoids an internal word on everyday screens, Italian avoids it too:

| The English avoids | So Italian never writes | Write instead |
|---|---|---|
| engine | `motore`, `engine` | `AI` |
| instance | `istanza` | `account AI` |
| server (on everyday screens) | `server` | `l'app`, or `il Cloud` when hosted. `server MCP` and Discord/Slack servers keep `server`. |
| Composio | `Composio` | `app collegate` |
| cloud computer | `computer nel cloud` | `desktop cloud` |
| VPS | `VPS` | `la tua macchina` / `il tuo server` |
| Local VM (on everyday screens) | `VM locale` | `desktop privato` |
| workspace | `spazio di lavoro`, `workspace` | `installazione`, or omit it. Exception: keep `spazio di lavoro` on the owner-facing labels exempted by `everyday-words.test.ts` (`rail.local`, `rail.localNumbered`) and `native.menu.newLocal`. |

Everyday screens are the key prefixes listed in `everyday-words.test.ts`:
chat, composer, approvals, sign-in, Today, notifications, the sidebar, the bot
panel, the Screen panel, MausBot Cloud flows, routines and automations, the
team map, Apps, and the Settings pages shown in Simple mode. On technical
screens, translate faithfully whatever English says (`server`, `VM locale`,
`VPS` are fine there).

Three English words are scheduled to retire (`it.todo` in
`everyday-words.test.ts`). Italian copy can use the clearer replacements when
not pointing at a control labelled with the old phrase:

- “This computer” → “questo Mac” or “questo PC” where the platform is known;
- “My Cloud” → “il Cloud”;
- “lend”, “lent”, “lending” → `condividere` or “lasciare usare …”. Avoid
  awkward calques like `il prestito` in everyday explanations where
  `condivisione` or “accesso temporaneo” reads more naturally.

On the welcome screens (`onboarding.*` and `cloudWelcome.*`), `computer` means
only the person's own device (“questo computer”, “il tuo computer”).

## Names kept as they are

These stay unchanged in every Italian string:

| Name | Why |
|---|---|
| OpenMausBot, MausBot | Product names. Never write `OMB` or another app's name (`vocabulary.test.ts`). |
| MausBot Cloud | Product name. `vocabulary.test.ts` requires it verbatim in every translation whose English contains it. Never write `OpenMausBot Cloud` or `MausBot Pro`. |
| Cloud (short for MausBot Cloud) | Product name, masculine: “il Cloud”, “nel Cloud”. Generic cloud infrastructure is lowercase `cloud`: “desktop cloud”. |
| Boat | Name of a third-party provider. Write it only where English says Boat; `vocabulary.test.ts` fails otherwise. |
| Jev, Maus | Product feature or character names. |
| Claude, Claude Code, ChatGPT, Codex, Grok, Gemini, Cursor, OpenCode, Antigravity, OpenAI, Anthropic, xAI, OpenRouter, Ollama, Groq, Cerebras | Third-party product and company names. |
| Slack, Discord, Telegram, WhatsApp, Gmail, Notion, GitHub, Chrome, Tailscale, Cloudflare Tunnel, Docker, Podman, Whop, Product Hunt | Third-party product names. |
| Admin, and labels inside the Admin console | The Admin console is not localized, so pointers keep its English labels. |
| `SKILL.md`, `MEMORY.md`, `config.toml`, `.ombbackup`, commands, paths, URLs, environment variables, keyboard shortcuts | Code and file names. |
| AI, MCP, API, CLI, URL, HTTPS, DNS, SSH, USB, ID, CSV, PNG, JPEG | Standard technical abbreviations. Always keep `AI`, never `IA`. |
| App, Bot, Chat, Desktop, File, Fork, Link, Login, Marketplace, Playbook, Plugin, Provider, Routine, Skill/Skills, Team, Trigger, Webhook, Backup | Established technical nouns kept in English. |

Names of macOS and Windows settings follow Apple's and Microsoft's official
Italian UI wording: “Impostazioni di Sistema → Privacy e sicurezza”,
“Registrazione schermo”, “Accessibilità”, “Tastiera”, “Finder”, “Terminale”,
“Elementi di login” on macOS; “Impostazioni” and “Esplora file” on Windows.

## Glossary

Change a term only after agreement with the Italian reviewers, and then update
the whole catalog consistently.

| English | Italian | Notes |
|---|---|---|
| account | account | “account AI” replaces “instance”. |
| Advanced mode | Modalità avanzata | Simple mode: “Modalità semplice”. |
| agent | agente | Only where English says agent. A bot is always `bot`. |
| AI | AI | Feminine: “l'AI”, “AI locale”. Always keep `AI`, never `IA`. |
| always-on home | computer principale sempre attivo | Avoid literal “casa sempre accesa”. |
| API key | chiave API | Plural: `chiavi API`. |
| app, apps | app | Feminine, invariable (`l'app`, `le app`). Avoid `applicazione` in UI copy. “Connected apps” → “App collegate”. |
| approval, approve | approvazione, approva | “Ask for approval” → “Chiedi approvazione”; “approval level” → “livello di approvazione”. |
| Auto (mode) | Auto | Chip and room mode. “Automatic” in full → “Automatico”. |
| automation | automazione | Plural `automazioni`. Distinct from `routine`. |
| backup | backup | Masculine, invariable. “Restore” → “Ripristina”. Not “copia di sicurezza”. |
| bot | bot | Masculine, invariable. Never `robot` or `agente`. |
| brief | riepilogo | A bot's brief/summary. |
| browser | browser | Masculine, invariable. |
| call (voice) | chiamata | “tool call” → “chiamata strumento” / “chiamata a uno strumento”. |
| cancel | annulla | Never `cancella` (which confuses with `delete`). |
| chat (the screen) | chat | The chat surface: “nella chat”, “Apri la chat”. A single thread is a `conversazione`. |
| Chief of Staff | Chief of Staff | Keep consistent across role labels. |
| clear | cancella / svuota / reimposta | Never `chiarire`. |
| Cloud (MausBot Cloud) | Cloud | Masculine: “il Cloud”. Generic cloud → `cloud`. |
| cloud desktop | desktop cloud | Never “computer nel cloud”. |
| company | azienda | Organization → `organizzazione`. |
| computer | computer | “This computer” → “Questo computer”; “this Mac” → “questo Mac”. |
| connect, disconnect | connetti, disconnetti | For apps, servers and devices. Signing in to an account is `accedi`. |
| conversation | conversazione | Same word as `thread`. |
| delete | elimina | Destroys data permanently. Distinct from `rimuovi` and `annulla`. |
| department | reparto | Sidebar groups of bots (`sidebar.addDepartment` → “Aggiungi reparto”). |
| desktop (a bot's desktop) | desktop | Masculine, invariable. “Bot desktops” → “Desktop dei bot”. |
| desktop app | app desktop | “packaged desktop app” → “app desktop installata” (never “in pacchetto” or “con pacchetto”). |
| device | dispositivo | “paired device” → “dispositivo abbinato”. |
| download | scarica (verb), download (noun) | “Scarica l'originale”; “il download è terminato”. |
| email | email | Without hyphen in modern Italian UI (consistent across catalog). |
| enable, disable | attiva, disattiva | Follow the English verb. |
| engine | AI | On everyday screens. Never `motore`. “fallback engine” → “AI di riserva”. |
| file, folder | file, cartella | `file` is invariable masculine. |
| fork | fork | Masculine, invariable (“Crea fork della conversazione da qui”, “Fork della conversazione”). Never `forchetta`, `forcella`, `dirama` or `ramo`. |
| helper | componente ausiliario / helper | Never `aiutante`. |
| history | cronologia | Never `storia`. |
| installation | installazione | Replaces “workspace”. |
| instructions | istruzioni | “standing instructions” → “istruzioni permanenti”. |
| keychain | portachiavi | Masculine: “il portachiavi”, never “la portachiavi”. |
| Live | Live / In tempo reale | |
| Local VM | VM locale | Technical screens only. Everyday screens: “desktop privato”. |
| Logins (saved site logins) | Accessi | Match the Settings section label verbatim. |
| Marketplace | Marketplace | Masculine. |
| model | modello | AI model. When both AI model and template appear in one sentence, write “modello AI” and “template”. |
| model provider | provider di modelli | Always keep `provider` (never `fornitore`). |
| move | sposta | Never `Muovetevi!`. |
| mummy (mascot) | Mummia | Never `Mamma!`. |
| My Cloud | My Cloud | Place name matching the Electron menu label; prefer “il Cloud” in prose not pointing at the control. |
| On, Off | Attivo, Disattivo | Toggle states. |
| pair, pairing | abbina, abbinamento | “pairing link” → “link di abbinamento”. |
| passkey | passkey | Standard term in Italian (Apple/Google IT). |
| phone | telefono | |
| plan | piano | “Plan page” → “pagina Piano”. |
| playbook | playbook | Masculine, invariable. |
| plugin | plugin | Masculine, invariable. |
| preset | predefinito / preset | “preset bot” → “bot predefinito”. |
| preview | anteprima | “View” button → `Visualizza` or `Apri`. |
| private desktop | desktop privato | |
| provider | provider | Masculine, invariable (`il provider`, `i provider`). Never `fornitore`. |
| Quit (app menu) | Esci da {app} | `native.role.quitApp` (and `native.role.quit` → “Esci”). |
| Quit (tray) | Chiudi OpenMausBot | `native.tray.quit` (distinct from the app menu label). |
| remove | rimuovi | Takes an item out without destroying the underlying object. |
| retry, try again | Riprova | |
| room (group chat) | chat di gruppo | Product rooms only. Feminine: “la chat di gruppo”, “le chat di gruppo”; never `stanza` or bare `room`. When English “room” means space or server capacity (for example `server.room.wait`, “make room”), translate as `spazio` (or `memoria` for RAM). |
| routine | routine | Feminine, invariable. Distinct from `automazione`. |
| run | esegui (commands/tools), avvia (jobs/routines) | Noun “a run” → “esecuzione”. Never `correre` or `scappare`. |
| Screen (panel) | Schermo | “the Screen panel” → “il pannello Schermo”. |
| search | cerca, ricerca | Field label: “Cerca…”. |
| server | server | Technical screens only (see plain words). “MCP server” → “server MCP”. |
| Settings (this app) | Impostazioni | macOS system settings stay “Impostazioni di Sistema”. |
| share | condividi | |
| sign in | accedi | Buttons: “Accedi”, “Accedi al Cloud”. Never `firma`. |
| sign-in (noun) | accesso | “browser sign-ins” → “accessi del browser”. |
| sign-in code | codice di accesso | |
| sign out | esci / disconnetti | “signed out” → “disconnesso” (never “è firmato”). |
| skill, skills | skill / Skills | Keep in English, never `abilità` or `competenze`. Feminine invariable in prose (`la skill`, `le skill`); standalone section title uses `Skills`. `SKILL.md` stays unchanged. |
| Soul (bot setting) | Identità / Soul | Keep consistent with the bot settings tab label. |
| System Settings (macOS) | Impostazioni di Sistema | Apple's official Italian name. Windows Settings → “Impostazioni”. |
| tab | scheda | |
| team | team | Masculine, invariable. “teammate” → `collega` or `membro del team`. |
| Team map | Mappa del team | |
| template | modello / template | |
| thread | conversazione | Never `filo`. Use `conversazione` consistently for both `thread` and `conversation`. |
| trace (usage) | traccia | “View trace” → “Visualizza traccia”. |
| trial | prova | “free trial” → “prova gratuita”; “trial credit” → “credito di prova”. |
| trigger | trigger | Currently `sidebar.nav.triggers` uses `Trigger`. |
| turn (a bot's turn) | turno | |
| turn on, turn off | attiva, disattiva | |
| upload | carica | |
| Vault (Settings section) | Cassaforte | “Settings → Vault” → “Impostazioni → Cassaforte”. Also for 1Password vaults (1Password IT standard). Never `caveau` or `volta`. |
| wake, asleep | riattiva, in pausa / inattivo | Used for desktops and computers. |
| watch (monitor) | monitoraggio | Never `orologio`. |
| webhook | webhook | Masculine, invariable. |
| workspace | (do not use) | Say `installazione`, or omit it. Exception: keep `spazio di lavoro` in `rail.local`, `rail.localNumbered` and `native.menu.newLocal`. |

## Plurals

`t()` has no pluralization engine. It replaces each `{name}` passed in `params`, and replaces `{app}` with the product name unless `params` supplies `app`.

- **Key pairs.** English splits singular and plural into two keys (`…One` and
  `…Many`), picking `One` only when the count is `1`. Translate each key with
  natural Italian grammar: “1 automazione viene eseguita prima di questa” /
  “{count} automazioni vengono eseguite prima di questa”.
- **Zero uses the plural key,** which is natural in Italian (“0 bot”). When
  English provides an empty-state key, use `Nessun`/`Nessuna` or `Ancora
  nessun…`: “Nessun modello trovato”, “Ancora nulla in programma”.
- **One key for any count.** Some English values use `(s)`. Never copy `(s)`
  or `(i)`/`(e)` into Italian, where adjective and verb agreement breaks across
  the sentence. Rephrase as a label and a number, which reads cleanly for any
  count:
  - “{count} bot(s)” → “Bot: {count}”
  - “{count} paused routine(s)” → “Routine in pausa: {count}”
  - “{count} archived bot(s) will remain archived.” → “Bot che restano
    archiviati: {count}.”
  - “{bots} bot(s) · {conversations} conversation(s)” → “Bot: {bots} ·
    Conversazioni: {conversations}”

  If a sentence genuinely requires the number inline, request a `…One` /
  `…Many` split in `en.json` instead of writing `(i)`/`(e)`.

## How to edit the Italian catalog

1. Edit `src/locales/it.json` by hand. Keep every key identical to an English
   key and every placeholder unchanged. Do not add keys that English does not
   have.
2. Run the locale validator:

   ```sh
   pnpm i18n:check
   ```

   When `pnpm i18n:check` flags stale keys whose English source changed, update
   **every** flagged Italian translation from the new English first. If you
   instead remove a key to fall back to English, also update any Italian
   messages that reference its control label (including references beyond those checked by
   `src/locales/vocabulary.test.ts`), or prefer refreshing the translation
   directly. Only once no flagged key remains unrefreshed, update the recorded
   hashes and commit `src/locales/source-hashes.json` together with
   `src/locales/it.json`:

   ```sh
   node scripts/generate-locale.mjs it --accept
   pnpm i18n:check
   ```

   `--accept` records the current English hash for **all** keys present in
   `src/locales/it.json`, so never run it while any flagged key still holds an
   outdated translation.

3. Run lint and the locale test suite:

   ```sh
   pnpm lint
   pnpm exec vitest run src/locales src/lib/i18n.test.ts \
     src/components/ApprovalModeSelector.i18n.test.ts \
     src/components/ComputerPanel.i18n.test.ts \
     src/components/PluginsPanel.i18n.test.ts \
     src/components/SettingsModal.i18n.test.ts \
     src/components/Sidebar.i18n.test.ts \
     src/lib/chat-copy.i18n.test.ts
   ```

4. Check the screens you changed in Italian on an isolated test instance, never
   your own live app or data. See [`verification/README.md`](verification/README.md).
5. A native Italian speaker reviews the PR before it merges, as
   `CONTRIBUTING.md` requires. Model drafts are starting points, not
   authorities: always check every line against this guide.
