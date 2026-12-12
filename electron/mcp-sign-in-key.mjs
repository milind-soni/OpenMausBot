// The packaged desktop app keeps the key its MCP sign-ins are sealed with in the operating system's encrypted
// credential document, beside the pasted keys. The embedded server gets it in its environment at start and seals the
// sign-ins in its data folder itself. Anywhere the system has no real encryption (Linux on the "basic_text" backend,
// or none at all) there is no key, and the server keeps the owner-only plain file.
import { randomBytes } from "node:crypto";

export const MCP_SIGN_IN_KEY_CREDENTIAL = "mcpSignInKey";
export const MCP_SIGN_IN_KEY_ENV = "OMB_MCP_SIGN_IN_KEY";

const stored = (credentials) => {
  const value = credentials?.[MCP_SIGN_IN_KEY_CREDENTIAL];
  return typeof value === "string" && Buffer.from(value, "base64").length === 32 ? value : null;
};

/** `available()` is the strict check (real encryption); `unreadable()` is true when credentials.bin could not be read
 * this launch; `read()`/`update(derive)` are the app's credential document and its one serialized, encrypted writer. */
export function createMcpSignInKey({ packaged, available, unreadable, read, update, log, env = process.env, newKey = () => randomBytes(32).toString("base64") }) {
  // Never a key from the shell: only this app's own reaches its server.
  delete env[MCP_SIGN_IN_KEY_ENV];
  let mode = "plain";
  return {
    /** Before the first server start: finds or makes the key. */
    async ensure() {
      mode = "plain";
      if (!packaged) return;
      // A credential document that could not be read may hold the key: the server keeps nothing on disk this launch.
      if (unreadable()) { mode = "locked"; return; }
      let real = false;
      try { real = await available(); } catch {}
      if (!real) return;
      if (stored(read())) { mode = "sealed"; return; }
      try {
        await update((credentials) => (stored(credentials) ? credentials : { ...credentials, [MCP_SIGN_IN_KEY_CREDENTIAL]: newKey() }));
      } catch (error) {
        // The reason only: a credential never reaches the log.
        log(`mcp sign-in key not saved: ${error?.message ?? "error"}`);
      }
      mode = stored(read()) ? "sealed" : "locked";
    },
    /** What the server's environment carries: the key, an empty value for "keep nothing on disk", or nothing. */
    env() {
      if (mode === "plain") return {};
      return { [MCP_SIGN_IN_KEY_ENV]: mode === "sealed" ? stored(read()) ?? "" : "" };
    },
  };
}
