// Phone onboarding only chooses a route; the caller starts, verifies and stops it, and mints or cancels its pairing code.
import type { CliOptions } from "./cli.ts";
import { SetupCancelled, type SetupIo } from "./cli-prompts.ts";

export type PhoneKind = "ios" | "android";
export interface PhoneSetupResult {
  options: CliOptions;
  phone?: PhoneKind;
}
export interface PhoneSetupDependencies {
  /** May read saved tunnel credentials, but must not sign in or start a tunnel. */
  accountReady?(options: CliOptions): boolean | Promise<boolean>;
  login(options: CliOptions, io: SetupIo): Promise<number>;
}

/** An HTTPS origin, not proof a phone can reach it; never a pasted invitation, password, query token, localhost or unspecified bind. */
export function normalizePhoneOrigin(raw: string): string | null {
  const value = raw.trim();
  // Reject control characters before URL parsing can silently remove them.
  // eslint-disable-next-line no-control-regex
  if (!/^https:\/\/[^/]/i.test(value) || /[\s\u0000-\u001f\u007f\\?#@]/.test(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/") return null;
    if (!host || host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host.startsWith("127.")) return null;
    if (host === "[::]" || host === "[::1]" || /^\[::ffff:(?:0:0|7f[0-9a-f]{2}:[0-9a-f]+)\]$/.test(host)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export async function runPhoneSetup(
  options: CliOptions,
  io: SetupIo,
  deps: PhoneSetupDependencies,
): Promise<PhoneSetupResult> {
  const skip = (): PhoneSetupResult => ({ options });
  const selected = (phone: PhoneKind, route: Partial<CliOptions> = {}): PhoneSetupResult => ({
    options: { ...options, ...route, client: true, pair: true }, phone,
  });
  const signIn = async (): Promise<boolean> => {
    try {
      if (await deps.accountReady?.(options)) {
        io.log("Using your saved OpenMausBot account.");
        return true;
      }
      io.log("Sign in to an OpenMausBot account with a code sent by email. It is separate from your AI's account.");
      if (await deps.login(options, io) === 0) return true;
    } catch (error) {
      if (error instanceof SetupCancelled) throw error;
      // Account errors can carry credentials or URLs: never echo them into terminal logs.
    }
    io.log("Phone access could not be set up. Your AI is still saved, and you can add the phone later.", "problem");
    return false;
  };
  for (;;) {
    const device = await io.choose("Use MausBot on your phone too?", [
      "Skip for now",
      "iPhone or iPad — app or Safari",
      "Android — app or browser",
    ], 0);
    if (device === 0) return skip();
    const phone: PhoneKind = device === 1 ? "ios" : "android";
    if (options.tunnel) return await signIn() ? selected(phone) : skip();
    if (options.tailscale) {
      io.log("Keep Tailscale connected on this computer and your phone, on the same tailnet.");
      return selected(phone);
    }
    const existing = options.publicUrl ? normalizePhoneOrigin(options.publicUrl) : null;
    if (existing) {
      io.log("Your HTTPS address is checked before a code for the phone is shown.");
      return selected(phone, { publicUrl: existing });
    }
    io.log("MausBot listens only on this computer, so your phone needs a way in.");
    let back = false;
    while (!back) {
      const route = await io.choose("How should your phone reach this computer?", [
        "A MausBot web address — public, and only paired devices get in",
        "Tailscale — only your tailnet",
        "Your own HTTPS address — for a proxy you already run",
        "Back",
        "Skip for now",
      ], 4);
      if (route === 4) return skip();
      if (route === 3) { back = true; continue; }
      if (route === 0) {
        io.log("This opens a public HTTPS address through Cloudflare for as long as MausBot runs. Chat and settings need a paired device; the sign-in page and basic server identity are public. It may download the Cloudflare connector.");
        if (!await io.confirm("Allow this public endpoint and the download?", false)) continue;
        if (!await signIn()) return skip();
        return selected(phone, { tunnel: true, tailscale: false, publicUrl: undefined });
      }
      if (route === 1) {
        io.log("Tailscale must already be installed and signed in on this computer and your phone, with HTTPS certificates turned on for the tailnet.");
        if (!await io.confirm("Allow MausBot to serve HTTPS to your tailnet while it runs?", false)) continue;
        return selected(phone, { tailscale: true, tunnel: false, publicUrl: undefined });
      }
      io.log("Give the address of an HTTPS proxy that already points at this server: the address alone, without a password, code or path.");
      const answer = await io.ask("HTTPS address (Enter goes back): ");
      if (!answer.trim()) continue;
      const origin = normalizePhoneOrigin(answer);
      if (!origin) {
        io.log("That is not a public HTTPS address like https://maus.example.com, so it was not saved.", "problem");
        continue;
      }
      io.log("It is checked before a code for the phone is shown.");
      return selected(phone, { publicUrl: origin, tunnel: false, tailscale: false });
    }
  }
}
