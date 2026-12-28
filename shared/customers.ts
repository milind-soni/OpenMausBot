// Settings → Customers: the tenants of a server that uses the SDK (server/routes/customers.ts).
import type { PlatformKeys } from "./platform-keys.ts";

/** `off`: an admin stopped its access, everything kept; `hold`: its keys no longer work and it needs new ones. */
export type CustomerState = "on" | "off" | "hold";

export interface CustomerBot {
  botId: string;
  name: string;
  state: CustomerState;
  /** An admin stopped it. One on hold then stays off with new keys. */
  paused?: true;
  /** Why it is on hold: its keys were revoked, its history is missing, or its keys and its history are from different backups. */
  blocked?: "recovery_required" | "missing_journal" | "credential_mismatch";
  /** Only commands on the server bring this one back. */
  detached?: true;
  /** The bot's AI or this server's plan can't take these calls. */
  unavailable?: true;
  lastActivityAt?: number;
  /** Chats answered and failed over the last seven days. */
  answers: number;
  failures: number;
  /** Why the latest chat failed: a RunFailure code of the SDK. */
  lastFailure?: string;
  /** Replies stopped at an approval that only someone in the app can give. */
  waiting: number;
}

export interface Customer {
  /** The tenant ID; null for bots installed without one, and with `nameLost`. */
  id: string | null;
  /** Its keys are gone and the history keeps only a hash of its ID. */
  nameLost?: true;
  bots: CustomerBot[];
}

/** Why this browser may not change customers; the list is still shown. */
export type CustomersLocked = "confirm_on_server" | "own_page_required" | "admin_origin_required" | "https_required";

export type CustomersView = { shown: false } | {
  shown: true;
  locked: CustomersLocked | null;
  /** The address changes are made at, with `admin_origin_required`. */
  adminOrigin?: string;
  /** What to run on the server for a sign-in that may, with `confirm_on_server` and `admin_origin_required`. */
  command?: string;
  used: number;
  limit: number;
  licensed: boolean;
  customers: Customer[];
  /** The latest verified backup of the customers' history; absent before the first. */
  backupAt?: number;
  /** The bots' sandbox is off: a bot that can run commands acts as the server's owner, whatever this page allows. */
  sandboxOff?: true;
  /** The AIs whose bots can answer a tenant: those that run a turn with no shell and no tools. */
  engines: string[];
};

export interface AddCustomerRequest {
  customer: string;
  name: string;
  instructions?: string;
  modelSelection: { instanceId: string; model: string };
}

export type ChangeCustomerRequest =
  | { action: "pause" | "resume"; customer: string }
  | { action: "keys"; customer: string; botId: string }
  /** `confirm`: the customer's ID again, typed by the person. */
  | { action: "remove"; customer: string; confirm: string };

/** `keys`: shown once and kept nowhere. */
export interface CustomerChanged {
  view: CustomersView;
  keys: PlatformKeys[];
  /** The bots the change did not reach, each with its reason; the customer's others did change. */
  failed: { botId: string; error: string }[];
}

export type CustomerTest = { status: "running" } | { status: "answered"; reply: string }
  | { status: "needs_approval" } | { status: "failed"; reason: string };
