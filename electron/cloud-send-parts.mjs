// Send to My Cloud: what each server reports it has (GET /api/cloud-send), and what this computer sends. One direction,
// this computer to the person's own Cloud. Shared by the server (which hashes its own records) and main (which plans).

/** A bot, compared and sent part by part: each part is the fields PATCH /api/bots/:id takes for it. */
export const BOT_PARTS = Object.freeze({
  name: ["name"],
  title: ["title"],
  description: ["description"],
  soul: ["soul"],
  look: ["color", "mascotExpression", "mascotBody", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY"],
  model: ["modelSelection"],
  access: ["approvalMode", "alwaysAllow"],
  voice: ["speakReplies", "replyStyle", "voice", "voiceNotes"],
  tools: ["browser", "composio", "connectorTools", "connectorScopes", "outbound", "xResearch", "mcpServers", "mcpOptIns", "toolScope"],
  memory: ["memoryEnabled", "memoryUpkeep", "memoryLearnAboutMe"],
  team: ["section"],
  habits: ["notifications", "parkDirectMessages", "helperModel", "cacheKeepWarm", "recordBrowserSteps"],
});
/** A bot's parts only a move compares and carries: My Cloud sets them over its own move route, under the same ids. */
export const MOVE_BOT_PARTS = Object.freeze({
  archived: ["hidden"],
  pinned: ["pinned"],
  chief: ["chiefOfStaff", "managedSections"],
  helper: ["defaultBot", "sidebarHidden", "welcomed"],
  fallback: ["fallback"],
  projects: ["projects"],
  playbooks: ["playbooks"],
  package: ["installedPackage"],
  library: ["assignedSkills"],
});
/** Each server stores a picture under its own name, so the picture is compared by its bytes. */
export const PICTURE_PART = "picture";
export const SETTINGS = Object.freeze(["profile", "language"]);
/** What only a move carries, each by its own id: automations go last, after the chats, and arrive switched off. */
export const AUTOMATION_KINDS = Object.freeze(["routine", "call", "webhook", "app-event", "app-watch"]);
export const MOVE_KINDS = Object.freeze([...AUTOMATION_KINDS, "imported-skill", "library-skill"]);
export const KINDS = Object.freeze(["bot", "skill", "login", "1password", "secret", "setting", ...MOVE_KINDS]);
/** A part a server has no value for. */
export const EMPTY = "-";
/** What either page closes the one-time move's own line by (cloud-send:dismiss). */
export const MOVE_LINE = "one-home";
/** What My Cloud's page closes the line of a bot moving into a team by. */
export const TEAM_MOVE_LINE = "team-move";
export const BOT_MOVE_LINE = "bot-move";
/** Logins, 1Password and saved secrets are compared by when they changed, never by their secrets: two sides that both
 * have one were set up on their own, and from then on a change here goes. */
const CONTENT_COMPARED = new Set(["bot", "skill", "setting", ...MOVE_KINDS]);

export const itemKey = Object.freeze({
  bot: (id) => `bot:${id}`,
  skill: (botId, name) => `skill:${botId}:${name}`,
  /** A login kept to one exact host is its own account there, so the host is part of its key. */
  login: (site, username, exactHost) => `login:${site}|${String(username).toLowerCase()}${exactHost ? `|${exactHost}` : ""}`,
  onePassword: () => "1password",
  /** A saved Vault secret, by its id here: it keeps that id on My Cloud, so an MCP server's `vault:<id>` moves with it. */
  secret: (id) => `secret:${id}`,
  setting: (name) => `setting:${name}`,
  /** A move's kinds: `routine`, `call`, `webhook`, `app-event` by id, `app-watch` by its bot's, `imported-skill` and `library-skill` by name. */
  moved: (kind, id) => `${kind}:${id}`,
});

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const KEY = /^(?:bot:[\w-]{1,128}|skill:[\w-]{1,128}:[a-z0-9-]{1,64}|login:[^|\s]{1,253}\|[^\n]{0,1024}|1password|secret:[\w-]{1,128}|setting:[a-z]{1,40}|(?:routine|call|webhook|app-event|app-watch):[\w-]{1,128}|(?:imported|library)-skill:[a-z0-9-]{1,64})$/u;
const PART = /^[a-z]{1,20}$/u;
const HASH = /^[\w:.-]{1,80}$/u;

/** At most this many items of a server's answer are read. */
const SUMMARY_ITEMS = 200_000;

/** A server's answer, kept only in the shape main and the page rely on; anything else is dropped, never guessed. What is
 * dropped is never taken for "My Cloud has none": the kinds of the items that could not be read are kept (`unread`), and
 * an item read without some of its parts is marked (`garbled`), so a copy holds back what it cannot rule out
 * (`holdUnsaid`). An item of a kind this computer does not know stands for none of its own. `made`: what My Cloud made a
 * bot with, when a send asked for that bot by its id (server/cloud-copy-made.ts). `watches`: what each bot watches and
 * follows, apart from the items, as no plan compares it: it goes as it is at the switch, or not at all (`appWatch`). */
export function parseSendSummary(value) {
  if (!record(value) || value.v !== 1 || !Array.isArray(value.items)) return null;
  const items = [], watches = [], unread = new Set(value.items.length > SUMMARY_ITEMS ? KINDS : []);
  for (const item of value.items.slice(0, SUMMARY_ITEMS)) {
    if (!record(item) || !KINDS.includes(item.kind)) continue;
    if (typeof item.key !== "string" || !KEY.test(item.key) || !record(item.parts)) { unread.add(item.kind); continue; }
    const parts = Object.fromEntries(Object.entries(item.parts).filter(([part, hash]) => PART.test(part) && typeof hash === "string" && HASH.test(hash)));
    (item.kind === "app-watch" ? watches : items).push({
      key: item.key, kind: item.kind, label: typeof item.label === "string" ? item.label.slice(0, 200) : "",
      ...(typeof item.detail === "string" && item.detail ? { detail: item.detail.slice(0, 200) } : {}),
      ...(typeof item.id === "string" && item.id.length <= 300 ? { id: item.id } : {}),
      ...(typeof item.bot === "string" && /^[\w-]{1,128}$/u.test(item.bot) ? { bot: item.bot } : {}),
      parts,
      ...(item.returning === true ? { returning: true } : {}),
      ...(Object.keys(parts).length < Object.keys(item.parts).length ? { garbled: true } : {}),
      ...(record(item.made) ? { made: Object.fromEntries(Object.entries(item.made).filter(([part, hash]) => PART.test(part) && typeof hash === "string" && HASH.test(hash))) } : {}),
    });
  }
  return { v: 1, appVersion: typeof value.appVersion === "string" ? value.appVersion.slice(0, 40) : null, items, ...(watches.length ? { watches } : {}), ...(value.chats === 1 ? { chats: true } : {}), ...(value.vault === 1 ? { vault: true } : {}), ...(value.appWatch === 1 ? { appWatch: true } : {}), ...(value.mcpAccess === 1 ? { mcpAccess: true } : {}),
    ...(unread.size ? { unread: [...unread] } : {}) };
}

/** What a copy cannot rule out My Cloud holds, because its summary had items of that kind it could not read (`unread`),
 * or this item read only in part (`garbled`): the row is not sent, and is returned to be named. A login is held whether
 * new there or already there (My Cloud saves over any login of its account); a kind kept by id only when new there. */
export function holdUnsaid(planned, theirs) {
  const unread = new Set(theirs?.unread ?? []), garbled = new Set((theirs?.items ?? []).filter((item) => item.garbled).map((item) => item.key));
  if (!unread.size && !garbled.size) return [];
  const held = [];
  for (const row of planned.rows) {
    if (row.state === "unsaid") { held.push(row); continue; }
    if (row.state !== "only-here" && row.state !== "to-update") continue;
    if (!garbled.has(row.key) && !(unread.has(row.kind) && (row.state === "only-here" || row.kind === "login"))) continue;
    row.state = "unsaid";
    delete row.parts;
    held.push(row);
  }
  return held;
}

/**
 * The one rule, three-way per part. `sent[key][part]` is [this computer's hash, My Cloud's hash] right after the last
 * send, or when both were last seen equal. A part goes when it changed here since and is unchanged there, or when My
 * Cloud has nothing for it ("-"). Any other difference is My Cloud's to keep ("differs") unless the person chooses
 * this computer's (`force`). An item sent before and gone from My Cloud was removed there: it is never brought back,
 * and its switch turns off. `off[key]`: the "Also on My Cloud" switch, off ("you") or off after a removal ("removed").
 * `theirs[key]`: the parts a copy left as My Cloud's own (settleDiffering); each stays My Cloud's, whatever changes here
 * after, until both sides hold the same or the person chooses this computer's. `made`: the bots a send made on My Cloud
 * whose fields are not all recorded yet; the ones not recorded go whatever My Cloud's defaults are. `held`: the ids of
 * bots My Cloud holds though its summary leaves them out (cloud-send.mjs `unlisted`). `repair`: a bot coming back to My
 * Cloud keeps what changed there since it last went, as any other thing does, and gets the rest.
 *
 * @returns {{ rows: Array<{ key: string, kind: string, label: string, detail?: string, id?: string, bot?: string,
 *   state: "only-here" | "on-both" | "to-update" | "differs" | "removed" | "off" | "unsaid", parts?: string[], differs?: string[] }>,
 *   cloudOnly: Array<{ key: string, kind: string, label: string, detail?: string, bot?: string }>,
 *   baseline: Record<string, Record<string, [string, string]>>, removed: string[] }}
 */
export function planSend({ local, cloud, sent = {}, off = {}, force = [], theirs: left = {}, made = [], held = [], repair = false }) {
  const forced = new Set(force), fresh = new Set(made), unlisted = new Set(held), unread = new Set(cloud?.unread ?? []);
  const there = new Map((cloud?.items ?? []).map((item) => [item.key, item]));
  const here = new Set();
  const rows = [], baseline = {}, removed = [];
  const botRow = new Map();
  const ordered = [...(local?.items ?? [])].sort((a, b) => (a.kind === "bot" ? 0 : 1) - (b.kind === "bot" ? 0 : 1));
  for (const item of ordered) {
    here.add(item.key);
    const base = { key: item.key, kind: item.kind, label: item.label, ...(item.detail ? { detail: item.detail } : {}), ...(item.id ? { id: item.id } : {}),
      ...(item.bot ? { bot: item.bot } : {}) };
    const parent = item.bot ? botRow.get(itemKey.bot(item.bot)) : null;
    const settled = (row) => { rows.push(row); if (item.kind === "bot") botRow.set(item.key, row); };
    if (off[item.key] || (parent && (parent.state === "off" || parent.state === "removed"))) {
      settled({ ...base, state: off[item.key] === "removed" || parent?.state === "removed" ? "removed" : "off" });
      continue;
    }
    const theirs = there.get(item.key), last = record(sent[item.key]) ? sent[item.key] : null;
    if (!theirs) {
      // My Cloud holds the bot and leaves it out of its list (one nobody used there): not removed, and not made again.
      if (item.kind === "bot" && unlisted.has(item.id)) settled({ ...base, state: "on-both" });
      // Gone from a summary that had items of its kind this computer could not read is not known to be gone, nor what
      // belongs to it (parseSendSummary): neither removed nor sent (`unsaid`).
      else if (last && (unread.has(item.kind) || parent?.state === "unsaid")) settled({ ...base, state: "unsaid" });
      else if (last && !(parent && parent.state === "only-here")) {
        removed.push(item.key);
        settled({ ...base, state: "removed" });
      } else settled({ ...base, state: "only-here" });
      continue;
    }
    const parts = [], differs = [];
    // What the other side kept of a bot coming back to it (server/cloud-send.ts `returning`) is older than this side's.
    // In a repair the bot was already moved and only never arrived, so what changed there since that move is the newer.
    const back = theirs.returning === true, returning = back && !repair;
    const own = new Set(Array.isArray(left[item.key]) ? left[item.key] : []);
    for (const [part, mine] of Object.entries(item.parts)) {
      const cloudHash = theirs.parts[part] ?? EMPTY;
      const pair = Array.isArray(last?.[part]) ? last[part] : null;
      if (back && repair && mine !== cloudHash) (unchangedThere(pair, cloudHash) ? parts : differs).push(part);
      else if (mine === cloudHash || (!returning && !pair && !CONTENT_COMPARED.has(item.kind) && cloudHash !== EMPTY)) {
        if (!pair || pair[0] !== mine || pair[1] !== cloudHash) (baseline[item.key] ??= {})[part] = [mine, cloudHash];
      } else if (!returning && own.has(part) && !forced.has(item.key)) differs.push(part);
      else if (!returning && pair && mine === pair[0]) continue;
      else if (returning || (pair && cloudHash === pair[1]) || (cloudHash === EMPTY && mine !== EMPTY) || forced.has(item.key) || (fresh.has(item.key) && !pair)) parts.push(part);
      else differs.push(part);
    }
    if (back && repair && differs.length && writtenWhole(item.kind)) differs.push(...parts.splice(0));
    settled({ ...base, state: parts.length ? "to-update" : differs.length ? "differs" : "on-both",
      ...(parts.length ? { parts } : {}), ...(differs.length ? { differs } : {}) });
  }
  const cloudOnly = (cloud?.items ?? []).filter((item) => !here.has(item.key))
    .map((item) => ({ key: item.key, kind: item.kind, label: item.label, ...(item.detail ? { detail: item.detail } : {}), ...(item.bot ? { bot: item.bot } : {}) }));
  return { rows, cloudOnly, baseline, removed };
}

/** Nobody changed this part on My Cloud since it last went, or was last compared (`pair`, cloud-send.mjs `sent`). */
export const unchangedThere = (pair, cloudHash) => (Array.isArray(pair) ? pair[1] === cloudHash : cloudHash === EMPTY);

/** A plan that carries everything has nobody to ask, so a part both sides hold otherwise is My Cloud's (§2.2).
 *
 * A move happens once: it records each such part as settled (`kept.sent`), so its check (manifestGaps) agrees with the
 * plan instead of calling the part missing on every pass.
 *
 * A copy runs again and again, so it settles nothing: a settled part would read as "unchanged on My Cloud" to the next
 * copy, which would then send this computer's next change over My Cloud's own. It keeps the parts by name instead
 * (`kept.theirs`, rewritten by every copy's plan), which planSend and the copy's check both read. A kind written whole
 * (`writtenWhole`: a skill, 1Password) goes entirely or not at all, so while one part is My Cloud's own none of it goes. */
/** The kinds a send writes part by part (PATCH with only those fields); every other kind is written whole. */
const BY_PART = new Set(["bot", "setting"]);
/** A kind a copy sends all of or none of. A routine is settled part by part where it is sent (cloud-send-kinds.mjs routineDefinition). */
export const writtenWhole = (kind) => !BY_PART.has(kind) && kind !== "routine";
/** A part My Cloud only ever adds to, by id: sending it writes over nothing. */
const addsOnly = (kind, part) => kind === "routine" && part === "runs";

/**
 * THE COPY RULE. A copy writes over a part My Cloud holds only when the record proves that what My Cloud holds there
 * is this computer's: `kept.proof[key][part]` is My Cloud's hash of the part as it was right after this computer wrote
 * it, or when both sides were seen holding the same. Only `prove` and `agree` below write it; nothing that merely
 * compares, settles or assumes does. So a copy never trusts `kept.sent` by itself: a pair a move settled, a pair taken
 * as "the same" on first contact for a kind whose two sides cannot be compared, a part My Cloud emptied, and a part
 * changed on My Cloud beside the one being sent all lack proof, and all stay My Cloud's.
 *
 * Without proof no part goes, not even of a bot a send of this computer made and never finished filling (`kept.created`):
 * right after making a bot a send reads it back from My Cloud and proves what it was made with (cloud-send.mjs addBot),
 * so a field changed there since is My Cloud's. A Cloud that cannot answer that read gives no proof, and the fields
 * that did not arrive are left and named. An empty part is no exception: emptied on My Cloud, it is My Cloud's.
 *
 * This is the one place a copy's rows pass before anything is written (settleDiffering calls it first): what it holds
 * back becomes `differs`, so it is kept by name in `kept.theirs` and named in the result like any other part left as
 * My Cloud's. A kind written whole goes only when every part of it passes.
 */
export function guardCopy(planned, kept, here, there) {
  for (const row of planned.rows) {
    const item = here.get(row.key), on = there.get(row.key);
    if (!row.parts?.length || !item || !on) continue;
    const proof = kept.proof?.[row.key] ?? {}, left = new Set(kept.theirs?.[row.key] ?? []);
    const free = (part) => {
      const cloudHash = on.parts[part] ?? EMPTY;
      if (addsOnly(row.kind, part) || item.parts[part] === cloudHash) return true;
      return !left.has(part) && proof[part] !== undefined && proof[part] === cloudHash;
    };
    const stays = (BY_PART.has(row.kind) ? row.parts : Object.keys(item.parts)).filter((part) => !free(part));
    if (!stays.length) continue;
    row.differs = [...new Set([...(row.differs ?? []), ...stays])];
    row.parts = row.parts.filter((part) => !stays.includes(part));
    // What is left of a kind written whole waits with it (not kept as My Cloud's: it goes once the rest is the same).
    if (writtenWhole(row.kind) && row.parts.length) { row.waits = row.parts; row.parts = []; }
    else if (row.kind === "routine") row.parts = row.parts.filter((part) => addsOnly(row.kind, part));
    if (!row.parts.length) { delete row.parts; row.state = "differs"; }
  }
}

/** A copy leaves this thing as My Cloud's own and names it: none of it goes, in this pass or while the plan says so. */
export function holdRow(row, kept, parts) {
  row.differs = [...new Set([...(row.differs ?? []), ...(row.parts ?? []), ...parts])];
  delete row.parts;
  row.state = "differs";
  (kept.theirs ??= {})[row.key] = [...row.differs];
}

/** A login's account as My Cloud's own save matches it (server/vault-store.ts sameAccount): its site and username,
 * whatever host it may be kept to. */
const accountOf = (item) => `${item.key.slice(0, item.key.indexOf("|"))}|${String(item.detail ?? "").toLowerCase()}`;

/** My Cloud saves a login over any login it holds of the same account, also one kept to a host and so listed under
 * another key. In a copy a login goes only while My Cloud holds no other login of its account that may be its own:
 * otherwise it is My Cloud's own, left and named. Another of the account that is this computer's too, as this computer
 * last put it there, stands in nobody's way. Returns whether something was held, and the logins of each account this
 * computer has more than one of, by label, for the copy to say once (`twins`). */
export function holdSameAccount(planned, kept, mine, theirs) {
  const here = new Map((mine?.items ?? []).map((item) => [item.key, item]));
  const there = new Map((theirs?.items ?? []).map((item) => [item.key, item]));
  const accounts = new Map(), ours = new Map();
  for (const item of theirs?.items ?? []) if (item.kind === "login") accounts.set(accountOf(item), [...(accounts.get(accountOf(item)) ?? []), item.key]);
  for (const item of mine?.items ?? []) if (item.kind === "login") ours.set(accountOf(item), [...(ours.get(accountOf(item)) ?? []), item]);
  const ownHere = (key) => here.has(key) && kept.proof?.[key]?.saved !== undefined && kept.proof[key].saved === there.get(key)?.parts.saved;
  const heldAccounts = new Set();
  for (const row of planned.rows) {
    const item = here.get(row.key);
    if (row.kind !== "login" || !item || (row.state !== "only-here" && row.state !== "to-update")) continue;
    if (!(accounts.get(accountOf(item)) ?? []).some((key) => key !== row.key && !ownHere(key))) continue;
    holdRow(row, kept, Object.keys(item.parts));
    heldAccounts.add(accountOf(item));
  }
  // Said only where both went as they are.
  const twins = [...ours.entries()].filter(([account, items]) => items.length > 1 && !heldAccounts.has(account)).map(([account, items]) => ({ account, labels: items.map((item) => item.label) }));
  const held = heldAccounts.size > 0;
  return { held, twins };
}

/** Both sides hold the same in these parts now: that is proof, whoever wrote them, and a part a copy left as My
 * Cloud's own is no longer (whatever made them the same: a person, or a move in between). And whatever both sides hold
 * is known to be on My Cloud from here on, so that gone from there later it reads as removed there, never as new. */
export function agree(kept, mine, theirs) {
  const there = new Map((theirs?.items ?? []).map((item) => [item.key, item]));
  let changed = false;
  for (const item of mine?.items ?? []) {
    const on = there.get(item.key);
    if (on && !kept.sent[item.key]) { kept.sent[item.key] = {}; changed = true; }
    for (const [part, hash] of Object.entries(on ? item.parts : {})) {
      if (hash !== (on.parts[part] ?? EMPTY)) continue;
      const left = kept.theirs?.[item.key];
      if (left?.includes(part)) {
        kept.theirs[item.key] = left.filter((other) => other !== part);
        if (!kept.theirs[item.key].length) delete kept.theirs[item.key];
        changed = true;
      }
      if (kept.proof?.[item.key]?.[part] === hash) continue;
      ((kept.proof ??= {})[item.key] ??= {})[part] = hash;
      changed = true;
    }
  }
  return changed;
}

/** A send wrote these parts of an item (`recorded`) and My Cloud answered with what it holds now (`theirs`): proof for
 * what was written. Of a kind written part by part, only the parts its row planned were; a new item and a kind written
 * whole were written entirely. A bot a send just made (`row` null) is proved as My Cloud made it, before it is filled. */
export function prove(kept, row, mine, theirs, recorded) {
  const proof = ((kept.proof ??= {})[mine.key] ??= {});
  const all = !row || row.state === "only-here" || !BY_PART.has(mine.kind);
  for (const part of recorded) {
    const cloudHash = theirs.parts[part] ?? EMPTY;
    if (!(all || row.parts?.includes(part) || mine.parts[part] === cloudHash)) continue;
    proof[part] = cloudHash;
    // This computer's own is what My Cloud holds there now (a move wrote it): the part is no longer My Cloud's own.
    const left = kept.theirs?.[mine.key];
    if (left?.includes(part)) { kept.theirs[mine.key] = left.filter((other) => other !== part); if (!kept.theirs[mine.key].length) delete kept.theirs[mine.key]; }
  }
}

export function settleDiffering(planned, kept, mine, theirs, copy, repair = false) {
  const here = new Map((mine?.items ?? []).map((item) => [item.key, item])), there = new Map((theirs?.items ?? []).map((item) => [item.key, item]));
  const own = {};
  let changed = false;
  if (copy) guardCopy(planned, kept, here, there);
  for (const row of planned.rows) {
    // A routine's runs are history My Cloud adds by id and never drops: when they are all that differs, it goes.
    if (row.kind === "routine" && row.differs?.includes("runs") && !row.differs.includes("def")) {
      row.differs = row.differs.filter((part) => part !== "runs");
      row.parts = [...(row.parts ?? []), "runs"];
      row.state = "to-update";
      if (!row.differs.length) delete row.differs;
    }
    if (copy && row.differs?.length) own[row.key] = [...row.differs];
    if (row.waits) { row.differs = [...(row.differs ?? []), ...row.waits]; delete row.waits; }
    // Held back for this copy only: the parts changed only here go once the others are the same on both sides.
    if (copy && row.differs && row.parts && writtenWhole(row.kind)) {
      row.differs = [...row.differs, ...row.parts];
      delete row.parts;
      row.state = "differs";
    }
    // Settled, a part My Cloud changed since would read as unchanged there to the next try of a repair, and go over it.
    for (const part of copy || (repair && there.get(row.key)?.returning) ? [] : row.differs ?? []) {
      kept.sent[row.key] = { ...kept.sent[row.key], [part]: [here.get(row.key).parts[part], there.get(row.key)?.parts[part] ?? EMPTY] };
      changed = true;
    }
  }
  if (copy && JSON.stringify(kept.theirs ?? {}) !== JSON.stringify(own)) { kept.theirs = own; changed = true; }
  return changed;
}

/** What waits to go: rows a send would carry. A skill of a bot that goes whole goes with it. */
export function pendingRows(plan) {
  const adding = new Set(plan.rows.filter((row) => row.kind === "bot" && row.state === "only-here").map((row) => row.key));
  return plan.rows.filter((row) => (row.state === "only-here" || row.state === "to-update") && !(row.bot && adding.has(itemKey.bot(row.bot))));
}

/** A stable name for one set of differences: the strip on My Cloud hides until it changes. */
export function differenceSignature(plan) {
  return pendingRows(plan).map((row) => `${row.key}#${row.state}#${(row.parts ?? []).join(",")}`).sort().join("\n");
}

const FAILURE_REASONS = 3;

/** What a send did not get across, grouped by reason (bots by name, logins only counted, never a site), and why a send
 * stopped as a whole; the strip on My Cloud and Settings → MausBot Cloud both say it. */
export function failedSummary(outcome) {
  const reasons = new Map();
  for (const entry of outcome.result.failed) {
    const reason = reasons.get(entry.error) ?? { what: { bots: [], skills: 0, logins: 0, onePassword: false, settings: 0, connections: 0, chats: false }, error: entry.error };
    const what = reason.what;
    if (entry.kind === "bot") what.bots.push(entry.label);
    else if (entry.kind === "connection") what.connections++;
    else if (entry.kind === "skill") what.skills++;
    else if (entry.kind === "login") what.logins++;
    else if (entry.kind === "secret") what.secrets = (what.secrets ?? 0) + 1;
    else if (entry.kind === "setting") what.settings++;
    else if (entry.kind === "1password") what.onePassword = true;
    else if (entry.kind === "chats") what.chats = true;
    reasons.set(entry.error, reason);
  }
  return { ...(reasons.size ? { reasons: [...reasons.values()].slice(0, FAILURE_REASONS) } : {}), ...(outcome.error ? { error: outcome.error } : {}) };
}

/** Close on My Cloud's strip: kept with the send whose result it closed. */
export const resultKey = (last) => `result:${last.at}`;
