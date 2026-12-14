export type CredentialType = string;

export type ResolvedCredential = {
  credentialType: CredentialType;
  material: string;
  expiresAt?: string;
};

export type CredentialVaultErrorCode =
  | "invalid_request"
  | "credential_missing"
  | "credential_revoked"
  | "credential_expired"
  | "client_unauthorized"
  | "user_unauthorized"
  | "service_authentication_invalid"
  | "version_unsupported"
  | "malformed_response"
  | "timeout"
  | "service_unavailable"
  | "request_failed";

export class CredentialVaultError extends Error {
  override readonly name = "CredentialVaultError";
  readonly code: CredentialVaultErrorCode;
  readonly status?: number;

  constructor(code: CredentialVaultErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }

  get retryable(): boolean {
    return this.code === "timeout" || this.code === "service_unavailable";
  }
}

export type CredentialVaultAuthentication = {
  serviceToken(): string | Promise<string>;
  endUserProof(): string | Promise<string>;
  tenantId(): string | Promise<string>;
  objectId(): string | Promise<string>;
};

export type CredentialVaultClientOptions = {
  endpoint: string;
  authentication: CredentialVaultAuthentication;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export interface CredentialVaultClient {
  resolve(credentialType: CredentialType): Promise<ResolvedCredential>;
}

const CONTRACT_VERSION = "v1";
const RESOLVER_PATH = "/internal/v1/credentials/resolve";
const DEFAULT_TIMEOUT_MS = 5_000;

const ERROR_MESSAGES: Record<CredentialVaultErrorCode, string> = {
  invalid_request: "The credential resolution request is invalid.",
  credential_missing: "The requested credential is missing.",
  credential_revoked: "The requested credential has been revoked.",
  credential_expired: "The requested credential has expired.",
  client_unauthorized: "The client is not authorized to resolve this credential.",
  user_unauthorized: "The end user is not authorized to resolve this credential.",
  service_authentication_invalid: "Credential vault service authentication failed.",
  version_unsupported: "The credential resolver contract version is unsupported.",
  malformed_response: "The credential vault returned a malformed response.",
  timeout: "The credential vault request timed out.",
  service_unavailable: "The credential vault is unavailable.",
  request_failed: "The credential vault request failed.",
};

function failure(code: CredentialVaultErrorCode, status?: number): CredentialVaultError {
  return new CredentialVaultError(code, ERROR_MESSAGES[code], status);
}

function endpoint(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw failure("invalid_request");
  }
  if (parsed.protocol !== "http:" || parsed.pathname !== RESOLVER_PATH
    || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw failure("invalid_request");
  }
  return parsed.toString();
}

function requiredString(value: string): string {
  if (!value.trim()) throw failure("invalid_request");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(payload: unknown): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.error)) return undefined;
  return typeof payload.error.code === "string" ? payload.error.code : undefined;
}

function responseError(status: number, payload: unknown): CredentialVaultError {
  const code = errorCode(payload);
  if (status === 401) return failure("service_authentication_invalid", status);
  if (status === 403 && code === "client_unauthorized") return failure(code, status);
  if (status === 403 && code === "user_unauthorized") return failure(code, status);
  if (status === 404 && code === "credential_missing") return failure(code, status);
  if (status === 410 && code === "credential_revoked") return failure(code, status);
  if (status === 410 && code === "credential_expired") return failure(code, status);
  if (status === 426 && code === "version_unsupported") return failure(code, status);
  if (status === 503) return failure("service_unavailable", status);
  return failure("request_failed", status);
}

function resolvedCredential(payload: unknown, requestedType: CredentialType): ResolvedCredential {
  if (!isRecord(payload) || payload.contractVersion !== CONTRACT_VERSION
    || !isRecord(payload.credential)) {
    throw failure("malformed_response");
  }
  const credential = payload.credential;
  if (credential.credentialType !== requestedType || typeof credential.material !== "string"
    || !credential.material || (credential.expiresAt !== undefined
      && (typeof credential.expiresAt !== "string" || !Number.isFinite(Date.parse(credential.expiresAt))))) {
    throw failure("malformed_response");
  }
  return {
    credentialType: requestedType,
    material: credential.material,
    ...(credential.expiresAt === undefined ? {} : { expiresAt: credential.expiresAt }),
  };
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error;
    return undefined;
  }
}

export function createCredentialVaultClient(options: CredentialVaultClientOptions): CredentialVaultClient {
  const url = endpoint(options.endpoint);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure("invalid_request");

  return {
    async resolve(credentialType) {
      requiredString(credentialType);
      try {
        const [serviceToken, endUserProof, tenantId, objectId] = await Promise.all([
          options.authentication.serviceToken(),
          options.authentication.endUserProof(),
          options.authentication.tenantId(),
          options.authentication.objectId(),
        ]);
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${requiredString(serviceToken)}`,
            "x-end-user-authorization": `Bearer ${requiredString(endUserProof)}`,
          },
          body: JSON.stringify({ contractVersion: CONTRACT_VERSION, credentialType, tenantId: requiredString(tenantId), objectId: requiredString(objectId) }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const payload = await responseJson(response);
        if (!response.ok) throw responseError(response.status, payload);
        if (payload === undefined) throw failure("malformed_response");
        return resolvedCredential(payload, credentialType);
      } catch (error) {
        if (error instanceof CredentialVaultError) throw error;
        if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
          throw failure("timeout");
        }
        throw failure("service_unavailable");
      }
    },
  };
}
