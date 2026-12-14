import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createEntraSourceDiagnostic } from "./entra-source-diagnostics.ts";

function request(remoteAddress: string, forwardedFor?: string): IncomingMessage {
  return { headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor }, socket: { remoteAddress } } as IncomingMessage;
}

describe("Entra source diagnostics", () => {
  it("matches a source, distinguishes another, and rotates with the process key", () => {
    const first = createEntraSourceDiagnostic(Buffer.alloc(32, 1));
    const rotated = createEntraSourceDiagnostic(Buffer.alloc(32, 2));
    const original = first(request("192.0.2.10"));
    expect(first(request("192.0.2.10"))).toEqual(original);
    expect(first(request("192.0.2.11")).sourceFingerprint).not.toBe(original.sourceFingerprint);
    expect(rotated(request("192.0.2.10")).sourceFingerprint).not.toBe(original.sourceFingerprint);
    expect(original.sourceFingerprint).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(JSON.stringify(original)).not.toContain("192.0.2.10");
  });

  it("reports trusted hop changes without changing the validated client fingerprint", () => {
    const diagnostic = createEntraSourceDiagnostic(Buffer.alloc(32, 1));
    const one = diagnostic(request("127.0.0.1", "198.51.100.8"));
    const two = diagnostic(request("127.0.0.1", "203.0.113.9, 198.51.100.8"));
    expect(one).toEqual({ sourceFingerprint: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), sourceHops: 1 });
    expect(two.sourceFingerprint).toBe(one.sourceFingerprint);
    expect(two.sourceHops).toBe(2);
  });

  it("ignores spoofed forwarding headers from untrusted peers", () => {
    const diagnostic = createEntraSourceDiagnostic(Buffer.alloc(32, 1));
    const direct = diagnostic(request("192.0.2.10"));
    for (const spoofed of ["198.51.100.8", "203.0.113.9, 198.51.100.8", "raw-header-secret"]) {
      expect(diagnostic(request("192.0.2.10", spoofed))).toEqual({ sourceFingerprint: direct.sourceFingerprint, sourceHops: 0 });
    }
    expect(direct.sourceHops).toBe(0);
  });

  it("bounds the hop count and never retains raw forwarded material", () => {
    const diagnostic = createEntraSourceDiagnostic(Buffer.alloc(32, 1));
    const raw = Array.from({ length: 100 }, (_, index) => `198.51.100.${index + 1}`).join(", ");
    const result = diagnostic(request("::1", raw));
    expect(result.sourceHops).toBe(64);
    expect(JSON.stringify(result)).not.toContain("198.51.100");
  });
});
