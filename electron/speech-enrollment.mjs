import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { join } from "node:path";
import { createManagedDesktopStore } from "./managed-desktop.mjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function requireTrust(valid) {
  if (!valid) throw new Error("Mac approval unavailable");
}

export function cloudSpeechSession(auth) {
  if (auth.speechOwner) {
    return auth.speechOwner === true && auth.cloudHome === true && !auth.cloudGuest && !auth.hosted &&
      !auth.speechPortal && !auth.team && !auth.teamSignIn && !auth.email && auth.via === "cookie" &&
      Array.isArray(auth.scopes) && auth.scopes.includes("admin") && auth.scopes.includes("client") &&
      typeof auth.owner === "string" && !!auth.owner && typeof auth.id === "string" && !!auth.id;
  }
  return auth.cloudHome === true && !auth.cloudGuest && !auth.hosted && !auth.speechPortal &&
    typeof auth.team?.id === "string" && auth.team.id.trim().length > 0 &&
    ["owner", "admin", "member"].includes(auth.team.role) &&
    typeof auth.email === "string" && !!auth.email && typeof auth.id === "string" && !!auth.id;
}

export function createMacEnrollment({ dir, encryption, prompt }) {
  const pending = new Set();
  return async function enrolledMac(origin, call, fetch, desktop) {
    const server = desktop ?? origin;
    const { signal } = call;
    function check() {
      signal.throwIfAborted();
      requireTrust(call.current());
    }
    async function request(path, data) {
      check();
      const response = await fetch(origin + path, {
        method: data ? "POST" : "GET", signal, cache: "no-store", redirect: "error",
        ...(data && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }),
      });
      requireTrust(response.status === 200 && !response.redirected);
      const result = await response.json();
      check();
      return result;
    }
    async function session() {
      const auth = await request("/api/auth/session");
      if (auth.speechOwner) {
        requireTrust(auth.kind === "session" && cloudSpeechSession(auth));
        return { email: auth.owner, id: auth.id, personal: true };
      }
      requireTrust(auth.kind === "session" && !auth.cloudGuest &&
        typeof auth.email === "string" && auth.email && typeof auth.id === "string" && auth.id);
      if (auth.hosted || auth.speechPortal) {
        requireTrust(auth.hosted === true && auth.speechPortal === true && !auth.cloudHome && !auth.team);
      } else if (auth.cloudHome || auth.team) {
        requireTrust(cloudSpeechSession(auth));
      }
      return { email: auth.email, id: auth.id, teamId: auth.team?.id, portal: auth.hosted === true };
    }

    requireTrust(desktop === undefined ? origin.startsWith("https://") && new URL(origin).origin === origin :
      /^desktop:[a-f0-9]{32}$/.test(desktop) && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
    requireTrust(await encryption.available());
    const { email, id, teamId, portal, personal } = await session();
    const scope = createHash("sha256").update(JSON.stringify(personal ? ["personal", server, email] : portal ? ["portal", server, email] : teamId ? [server, email, teamId] : [server, email])).digest("hex");
    requireTrust(!pending.has(scope));
    pending.add(scope);
    try {
      const store = createManagedDesktopStore({ file: join(dir, scope + ".bin"), encryption });
      const saved = await store.read();
      check();
      if (saved !== null) {
        requireTrust(saved.scope === scope && typeof saved.device === "string" && uuid.test(saved.device) &&
          typeof saved.registration === "string" && uuid.test(saved.registration) && typeof saved.key === "string");
        const privateKey = createPrivateKey(saved.key);
        requireTrust(privateKey.asymmetricKeyType === "ed25519");
        const { active } = await request("/api/speech/devices/status", {
          session: id, device: saved.device, registration: saved.registration,
        });
        requireTrust(typeof active === "boolean");
        if (active) return { server, device: saved.device, registration: saved.registration, privateKey };
      }

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const device = randomUUID();
      const mac = { session: id, device, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
      const { server: approvedHost, match } = await request("/api/speech/devices/begin", mac);
      requireTrust(approvedHost === server && typeof match === "string" && /^\d{6}$/.test(match));
      const proof = await prompt({ server, match, signal });
      requireTrust(typeof proof === "string" && /^\d{8}$/.test(proof));
      const current = await session();
      requireTrust(current.email === email && current.id === id && current.teamId === teamId && current.portal === portal && current.personal === personal);
      const { registration } = await request("/api/speech/devices/finish", { ...mac, match, proof });
      requireTrust(typeof registration === "string" && uuid.test(registration));
      await store.write({ scope, device, registration, key: privateKey.export({ type: "pkcs8", format: "pem" }) });
      check();
      return { server, device, registration, privateKey };
    } finally {
      pending.delete(scope);
    }
  };
}
