// Send to My Cloud: this computer's saved logins, saved Vault secrets and 1Password, each to My Cloud's own routes over
// the send's owner session (cloud-send.mjs). A secret reaches main only over the server's private port and goes only to
// that session.
import { botsOnCloud } from "./cloud-logins.mjs";

const VAULT_ID = /^[\w-]{1,128}$/u;
const ITEM_KEY = /^[\w-]{1,128}:[\w-]{1,128}$/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** `done(ctx, key)`: the send records the item as sent. */
export function createCredentialSends({ handoff, refusedError, CloudSendError, sentence, done }) {
  /** My Cloud's own 1Password refusal speaks to someone pasting a token on My Cloud's page; here it was this computer's.
   * 1Password refusing the token is final: sending it again can't help until 1Password is connected again here. */
  function onePasswordRefusal(answer) {
    const said = sentence(answer.body?.error);
    if (answer.status === 400 && said && /did not accept the token|not a whole 1Password|service account token/iu.test(said)) {
      return Object.assign(new CloudSendError("refused", "My Cloud's 1Password did not accept this computer's token: it may have been revoked, expired, or lost access to its vault. Connect 1Password again in this computer's Settings → Vault, and it goes to My Cloud by itself."), { final: true });
    }
    return refusedError("refused", answer, "My Cloud could not connect 1Password.");
  }

  async function sendLogin(ctx, row) {
    const handed = await handoff({ kind: "login", id: row.id });
    const login = handed?.login;
    if (!record(login)) throw new CloudSendError("local", "This login could not be read on this computer.");
    const kept = botsOnCloud(login.bots, ctx.cloudBots);
    const saved = await ctx.session.call("POST", "/api/logins", { site: login.site, username: login.username, password: login.password,
      ...(login.totp ? { totp: login.totp } : {}), bots: kept, exactHost: login.exactHost === true });
    if (!saved.ok) throw refusedError("refused", saved, "My Cloud could not save the login.");
    if (Array.isArray(login.bots) && kept.length < login.bots.length) ctx.result.notes.push({ kind: "narrowed", login: row.label });
    done(ctx, row.key);
    ctx.result.logins++;
  }

  /** A saved Vault secret, under its id here so an MCP server's `vault:<id>` keeps naming it there: never a linked item. */
  async function sendSecret(ctx, row) {
    const secret = (await handoff({ kind: "secret", id: row.id }))?.secret;
    if (!record(secret)) throw new CloudSendError("local", "This secret could not be read on this computer.");
    const kept = botsOnCloud(secret.bots, ctx.cloudBots);
    const saved = await ctx.session.call("POST", "/api/vault/secrets", { id: secret.id, name: secret.name, value: secret.value, bots: kept, source: secret.source, ...(secret.refOnly ? { refOnly: true } : {}) });
    if (!saved.ok) throw refusedError("refused", saved, "My Cloud could not save the secret.");
    if (Array.isArray(secret.bots) && kept.length < secret.bots.length) ctx.result.notes.push({ kind: "narrowed", login: row.label });
    done(ctx, row.key);
    ctx.result.secrets = (ctx.result.secrets ?? 0) + 1;
  }

  async function sendOnePassword(ctx, row) {
    const handed = await handoff({ kind: "1password" });
    const onePassword = handed?.onePassword;
    if (!record(onePassword) || typeof onePassword.token !== "string") throw new CloudSendError("local", "1Password is not connected on this computer.");
    const parts = row.parts ?? ["token", "vaults"];
    const connecting = row.state === "only-here" || parts.includes("token");
    // My Cloud's item choices become this computer's. Its own go ahead of the token (`keep`: other items there stay as they
    // were), so none is readable there under its vault's wider choice; ones handed back here go back there last, once all took.
    const items = Object.fromEntries(Object.entries(onePassword.itemGrants ?? {}).filter(([item]) => ITEM_KEY.test(item))
      .map(([item, bots]) => [item, botsOnCloud(bots, ctx.cloudBots)]));
    const putItems = async (keep) => {
      const kept = await ctx.session.call("PUT", "/api/logins/1password/items", keep ? { items, keep } : { items });
      // A Cloud too old for item choices has none to undo, but an item narrowed here must not open to every bot there.
      if (!kept.ok && !(kept.status === 405 && !Object.keys(items).length)) {
        throw refusedError("refused", kept, "My Cloud could not keep its 1Password logins to the same bots. Update My Cloud and send again.");
      }
      return kept;
    };
    const first = await putItems(true);
    // My Cloud kept vault and item choices of a 1Password disconnected there: a copy connecting this computer's replaces them, and says so.
    if (ctx.copy && row.state === "only-here" && Number(first.body?.had) > 0) ctx.result.notes.push({ kind: "1password-replaced" });
    if (connecting) {
      const connected = await ctx.session.call("POST", "/api/logins/1password", { token: onePassword.token });
      if (!connected.ok) throw onePasswordRefusal(connected);
    }
    try {
      for (const [vault, bots] of Object.entries(onePassword.grants ?? {})) {
        if (!VAULT_ID.test(vault)) continue;
        const granted = await ctx.session.call("PATCH", `/api/logins/1password/vaults/${encodeURIComponent(vault)}`, { bots: botsOnCloud(bots, ctx.cloudBots) });
        if (!granted.ok && granted.status !== 404) throw refusedError("refused", granted, "My Cloud connected 1Password but could not keep its vaults to the same bots.");
      }
      await putItems(false);
    } catch (error) {
      // Fail closed: a token this send connected is taken off again rather than left open wider than here.
      if (connecting) {
        const removed = await ctx.session.call("DELETE", "/api/logins/1password").catch(() => null);
        if (!removed?.ok) {
          throw new CloudSendError("refused", "My Cloud connected 1Password but could not keep its vaults to the same bots, nor disconnect it again. Disconnect 1Password in My Cloud's settings, then send again.", { cause: error });
        }
      }
      throw error;
    }
    done(ctx, row.key);
    ctx.result.onePassword = true;
  }

  return { sendLogin, sendSecret, sendOnePassword };
}
