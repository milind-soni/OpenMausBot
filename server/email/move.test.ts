import { beforeEach, describe, expect, it, vi } from "vitest";

import { EmailError, MOVE_MAX, MOVE_ROLES, moveMessages, openGuard, type MoveRole } from "./client.ts";
import { EMAIL_READ_TOOL_NAMES, EMAIL_TOOL_NAMES } from "../../shared/email.ts";
import type { EmailAccount } from "./store.ts";
import { EMAIL_TOOLS, emailToolCallProblem, isEmailRead } from "./tools.ts";

const imap = vi.hoisted(() => ({
  capabilities: new Map<string, boolean | number>(),
  enabled: new Set<string>(),
  folders: [] as Array<{ path: string; specialUse?: string }>,
  present: [] as number[],
  moves: [] as Array<{ range: number[]; destination: string; options: { uid?: boolean } }>,
  fetch: vi.fn(),
  messageMove: vi.fn(),
  messageDelete: vi.fn(),
  messageFlagsAdd: vi.fn(),
  exec: vi.fn(),
  release: vi.fn(),
  logout: vi.fn(async () => {}),
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    capabilities = imap.capabilities;
    enabled = imap.enabled;
    on() {}
    async connect() {}
    async list() { return imap.folders; }
    async getMailboxLock() { return { release: imap.release }; }
    fetch = imap.fetch;
    messageMove = imap.messageMove;
    messageDelete = imap.messageDelete;
    messageFlagsAdd = imap.messageFlagsAdd;
    exec = imap.exec;
    logout = imap.logout;
    close() {}
  },
}));

const account: EmailAccount = {
  address: "me@shop.example", username: "me", password: "fixture-only", connectedAt: 0,
  imap: { host: "imap.shop.example", port: 993, secure: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  imap.capabilities = new Map<string, boolean | number>([["MOVE", true], ["UIDPLUS", true]]);
  imap.enabled = new Set();
  imap.folders = [{ path: "INBOX" }, { path: "Archive" }];
  imap.present = [];
  imap.moves = [];
  imap.fetch.mockImplementation(async function* (range: number[]) {
    for (const uid of imap.present) if (range.includes(uid)) yield { uid };
  });
  imap.messageMove.mockImplementation(async (range: number[], destination: string, options: { uid?: boolean }) => {
    imap.moves.push({ range, destination, options });
    return { path: "INBOX", destination, uidMap: new Map(range.map((uid) => [uid, uid + 100])) };
  });
});

describe("moving mail between folders", () => {
  it("asks for the named folder, moves only uids that are there, and reports what it did not find", async () => {
    imap.folders = [{ path: "INBOX" }, { path: "Kunden/2026" }];
    imap.present = [7, 9];
    const result = await moveMessages(account, openGuard, { mailbox: "support", uids: [9, 7, 12], to: "Kunden/2026" });
    expect(result).toEqual({ to: "Kunden/2026", moved: [9, 7], not_found: [12] });
    expect(imap.moves).toEqual([{ range: [9, 7], destination: "Kunden/2026", options: { uid: true } }]);
    expect(imap.release).toHaveBeenCalledOnce();
    expect(imap.logout).toHaveBeenCalledOnce();
  });

  it.each([
    ["trash", "\\Trash", "Papierkorb"],
    ["junk", "\\Junk", "Spam"],
    ["archive", "\\Archive", "Archiv"],
  ] as const)("finds the %s folder by its SPECIAL-USE flag, whatever the server calls it", async (role, flag, path) => {
    imap.folders = [{ path: "INBOX" }, { path, specialUse: flag }];
    imap.present = [3];
    const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [3], role: role as MoveRole });
    expect(result).toEqual({ to: path, moved: [3], not_found: [] });
    expect(imap.moves).toEqual([{ range: [3], destination: path, options: { uid: true } }]);
  });

  it("uses UID MOVE where the server has it", async () => {
    imap.capabilities = new Map([["MOVE", true]]);
    imap.present = [5];
    await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [5], to: "Archive" });
    expect(imap.moves).toHaveLength(1);
  });

  it("takes the UID move path with UIDPLUS alone, where ImapFlow uses its COPY + UID EXPUNGE stand-in", async () => {
    imap.capabilities = new Map([["UIDPLUS", true]]);
    imap.present = [5];
    const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [5], to: "Archive" });
    expect(result.moved).toEqual([5]);
    expect(imap.moves).toEqual([{ range: [5], destination: "Archive", options: { uid: true } }]);
  });

  it("treats MOVE and UIDPLUS as present on an IMAP4rev2 session", async () => {
    imap.capabilities = new Map([["IMAP4rev2", true]]);
    imap.present = [5];
    await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [5], to: "Archive" });
    expect(imap.moves).toHaveLength(1);
  });

  it("refuses a server with neither MOVE nor UIDPLUS before touching the mailbox, so no plain EXPUNGE can run", async () => {
    imap.capabilities = new Map();
    imap.present = [1];
    const failed = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archive" }).catch((error: unknown) => error) as EmailError;
    expect(failed).toMatchObject({ code: "refused" });
    expect(failed.message).toContain("neither MOVE (RFC 6851) nor UIDPLUS (RFC 4315)");
    expect(imap.moves).toEqual([]);
    expect(imap.fetch).not.toHaveBeenCalled();
    expect(imap.messageDelete).not.toHaveBeenCalled();
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
    expect(imap.exec).not.toHaveBeenCalled();
    expect(imap.logout).toHaveBeenCalledOnce();
  });

  it("refuses a role no folder carries, and a folder path the mailbox does not have", async () => {
    imap.folders = [{ path: "INBOX" }];
    imap.present = [1];
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], role: "trash" }))
      .rejects.toMatchObject({ code: "not-found", message: expect.stringContaining("No folder") });
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Nope" }))
      .rejects.toMatchObject({ code: "not-found", message: expect.stringContaining('No mailbox "Nope"') });
    expect(imap.moves).toEqual([]);
    expect(imap.fetch).not.toHaveBeenCalled();
  });

  it("reports the uids it moved when the server confirms no COPYUID mapping", async () => {
    imap.messageMove.mockResolvedValue({ path: "INBOX", destination: "Archive" });
    imap.present = [4, 8];
    const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [8, 4, 9], to: "Archive" });
    expect(result).toEqual({ to: "Archive", moved: [8, 4], not_found: [9] });
  });

  it("fails when the server does not perform the move", async () => {
    imap.messageMove.mockResolvedValue(false);
    imap.present = [1];
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archive" }))
      .rejects.toMatchObject({ code: "server", message: "The mail server did not move the messages." });
  });

  it("answers every uid as not found, and asks the server nothing, when none of them is in the folder", async () => {
    imap.present = [];
    const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [4, 5], to: "Archive" });
    expect(result).toEqual({ to: "Archive", moved: [], not_found: [4, 5] });
    expect(imap.moves).toEqual([]);
    expect(imap.release).toHaveBeenCalledOnce();
    expect(imap.logout).toHaveBeenCalledOnce();
  });

  it("refuses a move with no destination or two destinations", async () => {
    for (const input of [{ mailbox: "INBOX", uids: [1] }, { mailbox: "INBOX", uids: [1], to: "Archive", role: "trash" }]) {
      await expect(moveMessages(account, openGuard, input as never)).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("exactly one") });
    }
  });
});

describe("the move tool as the harness advertises it", () => {
  it("is a write tool, not one of the reads", () => {
    expect(EMAIL_TOOL_NAMES).toContain("EMAIL_MOVE_MESSAGES");
    expect(EMAIL_READ_TOOL_NAMES as readonly string[]).not.toContain("EMAIL_MOVE_MESSAGES");
    expect(isEmailRead("EMAIL_MOVE_MESSAGES")).toBe(false);
    expect(isEmailRead("EMAIL_READ_MESSAGE")).toBe(true);
    expect(EMAIL_TOOLS.find((tool) => tool.name === "EMAIL_MOVE_MESSAGES")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it("needs uids and exactly one of to or role, and refuses the shapes the schema cannot say", () => {
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1], to: "Archive" })).toBeNull();
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1], role: "junk" })).toBeNull();
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1] })).toContain("exactly one");
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1], to: "Archive", role: "trash" })).toContain("exactly one");
    const bad = [
      { uids: [], to: "Archive" },
      { uids: [0], to: "Archive" },
      { uids: [1, 1], to: "Archive" },
      { uids: [1], role: "deleted" },
      { uids: [1], to: "" },
      { uids: Array.from({ length: MOVE_MAX + 1 }, (_, index) => index + 1), to: "Archive" },
    ];
    for (const args of bad) expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", args), JSON.stringify(args)).not.toBeNull();
    expect(MOVE_ROLES).toEqual(["trash", "junk", "archive"]);
  });
});
