export const SYNTHETIC_TYPE = "synthetic.contract-test-only";

export const successResponse = {
  contractVersion: "v1",
  credential: {
    credentialType: SYNTHETIC_TYPE,
    material: "SYNTHETIC_NOT_A_SECRET",
    expiresAt: "2099-01-01T00:00:00.000Z",
  },
};

export const errorResponse = (code: string) => ({ error: { code, message: "Synthetic fixture; not an upstream message." } });

export const contractCases = [
  { name: "missing credential", status: 404, body: errorResponse("credential_missing"), code: "credential_missing" },
  { name: "revoked credential", status: 410, body: errorResponse("credential_revoked"), code: "credential_revoked" },
  { name: "expired credential", status: 410, body: errorResponse("credential_expired"), code: "credential_expired" },
  { name: "unauthorized client", status: 403, body: errorResponse("client_unauthorized"), code: "client_unauthorized" },
  { name: "unauthorized user", status: 403, body: errorResponse("user_unauthorized"), code: "user_unauthorized" },
  { name: "invalid service authentication", status: 401, body: errorResponse("service_authentication_invalid"), code: "service_authentication_invalid" },
  { name: "unsupported version", status: 426, body: errorResponse("version_unsupported"), code: "version_unsupported" },
  { name: "service unavailable", status: 503, body: errorResponse("service_unavailable"), code: "service_unavailable" },
] as const;
