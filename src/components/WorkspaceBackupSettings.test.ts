import { Children, createElement, isValidElement, type EffectCallback, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceBackupSummary } from "../../shared/workspace-backup";

const fixture = vi.hoisted(() => ({ values: [] as unknown[], refs: [] as Array<{ current: unknown }>, index: 0, refIndex: 0, effects: [] as EffectCallback[], effectDeps: [] as Array<unknown[] | undefined>, api: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? initial() : initial;
    return [fixture.values[index], (next: unknown) => { fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next; }];
  },
  useRef: (initial: unknown) => fixture.refs[fixture.refIndex++] ??= { current: initial },
  useEffect: (effect: EffectCallback, deps?: unknown[]) => { fixture.effects.push(effect); fixture.effectDeps.push(deps); },
}));
vi.mock("@/state/store", () => ({ api: fixture.api }));
import { statusPollDelay, WorkspaceBackupRecovery, WorkspaceBackupRestartNotice, WorkspaceBackupSettings, WorkspaceBackupSummaryView } from "./WorkspaceBackupSettings";
import { computerPagePlace } from "./settings/settings-place";

type Node = ReactElement<{ children?: ReactNode; type?: string; disabled?: boolean; value?: string; onChange?: (event: unknown) => void; onSubmit?: (event: unknown) => void; onClick?: () => void }>;
function nodes(value: ReactNode): Node[] {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  // A row's description and message lines hold controls too (Learn more).
  const extra = node.props as { subtitle?: ReactNode; message?: ReactNode };
  return [node, ...Children.toArray(node.props.children).flatMap(nodes), ...Children.toArray(extra.subtitle).flatMap(nodes), ...Children.toArray(extra.message).flatMap(nodes)];
}
/** What the Import & export page hands the rows: the place it is for and the bots it may name. */
let settingsProps: Parameters<typeof WorkspaceBackupSettings>[0];
function render(recovery: boolean | "restart" | "cloud" = false) {
  fixture.index = 0; fixture.refIndex = 0; fixture.effects = []; fixture.effectDeps = [];
  let tree: ReactNode;
  function Capture() { tree = recovery === "restart" ? WorkspaceBackupRestartNotice() : recovery === "cloud" ? WorkspaceBackupRestartNotice({ serverRestarts: true }) : recovery ? WorkspaceBackupRecovery({ children: createElement("p", null, "Normal app") }) : WorkspaceBackupSettings(settingsProps); return tree; }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, nodes: nodes(tree) };
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const submit = (form: Node) => form.props.onSubmit!({ preventDefault: vi.fn() });
const change = (input: Node, value: string) => input.props.onChange!({ target: { value } });
const summary: WorkspaceBackupSummary = { format: "openmaus.workspace-backup", version: 1, id: "archive-id", createdAt: "2026-09-11T00:00:00Z", appVersion: "0.1.71", files: 9, directories: 3, bytes: 1234, bots: 2, groups: 1, threads: 4, messages: 8, warnings: ["Fixture warning"], exclusions: ["Saved account credentials and connections", "External CLI sign-ins"] };
let storage: Map<string, string>;
let session: Map<string, string>;
beforeEach(() => {
  fixture.values = []; fixture.refs = []; fixture.index = 0; fixture.effects = []; fixture.effectDeps = []; fixture.api.mockReset(); settingsProps = undefined;
  storage = new Map();
  session = new Map();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value), removeItem: (key: string) => session.delete(key) });
  vi.stubGlobal("window", { location: { reload: vi.fn() } });
});
afterEach(() => vi.unstubAllGlobals());
async function ready() { fixture.api.mockResolvedValueOnce({ busy: false }); render(); fixture.effects[0](); await flush(); }
/** Each backup action is a row whose button opens its own small dialog. */
const open = (which: "export" | "import") => { render().nodes.find((node) => (node.props as Record<string, unknown>)[`data-backup-${which}`] === "")!.props.onClick!(); };
const formOf = (id: string) => render().nodes.find((node) => node.type === "form" && (node.props as { id?: string }).id === id)!;

/** The server's answer to the one part a small file is. */
const whole = (file: File) => ({ received: file.size, total: file.size, complete: true });

describe("Settings full backups", () => {
  it("shows two rows, each opening a dialog with its file input or password fields, the details behind Learn more, and a validated summary with warnings", async () => {
    await ready();
    let html = render().html;
    expect(html).toContain("Password-protected. Saved logins are not included.");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain('type="file"');
    render().nodes.find((node) => (node.type as { name?: string }).name === "LearnMore")!.props.onClick!();
    open("export"); open("import");
    html = render().html;
    expect(html).toContain('type="file" accept=".ombbackup"');
    expect(html.match(/type="password"/g)).toHaveLength(3);
    expect(html).toContain("the disks of remote desktops");
    expect(html).toContain("Saved account credentials and connections are not included");
    expect(html).toContain("existing credentials on the destination stay unchanged");
    expect(html).toContain("not automatically redacted");
    expect(html).not.toContain("Replace installation");
    const preview = renderToStaticMarkup(createElement(WorkspaceBackupSummaryView, { summary }));
    for (const text of ["Validated backup", "0.1.71", "Bots", "Threads", "Messages", "Fixture warning", "External CLI sign-ins"]) expect(preview).toContain(text);
  });

  it("exports encrypted state by POST and downloads without putting the password in a URL or storage", async () => {
    await ready();
    storage.set("omb-drafts", "private draft"); storage.set("auth-token", "not exported"); storage.set("omb-webhook-credentials", "not exported either");
    open("export");
    let view = render();
    const passwords = view.nodes.filter((node) => node.type === "input" && node.props.type === "password");
    change(passwords[0], "correct horse battery"); change(passwords[1], "correct horse battery");
    view = render();
    const link = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: () => link, body: { append: vi.fn() } });
    fixture.api.mockRejectedValueOnce(Object.assign(new Error("524"), { status: 524 }));
    const form = formOf("backup-export");
    submit(form); submit(form); await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2); // one status, one export
    const [path, init] = fixture.api.mock.calls[1];
    const requestId = session.get("omb-backup-export-request");
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(path).toBe(`/api/workspace-backup/export-jobs/${requestId}`);
    expect(JSON.parse(init.body)).toEqual({ password: "correct horse battery", clientState: { "omb-drafts": "private draft" } });
    expect([...storage.values()]).not.toContain("correct horse battery");
    expect([...session.values()]).toEqual([requestId]);
    expect(render().html).not.toContain('value="correct horse battery"');
    expect(render().html).not.toContain('id="backup-export"');
    fixture.api.mockResolvedValueOnce({ state: "ready", id: "download-id", filename: "fixture.ombbackup", expiresInMs: 60_000 })
      .mockResolvedValueOnce({ busy: false });
    const stopPolling = fixture.effects[1]();
    try {
      await flush();
      expect(fixture.api.mock.calls[2][0]).toBe(path);
      expect(link.href).toBe("/api/workspace-backup/download/download-id");
      expect(link.click).toHaveBeenCalledOnce();
    } finally { stopPolling?.(); }
  });

  it("recovers a saved export after reopening settings and offers a manual download", async () => {
    session.set("omb-backup-export-request", "e4238912-594a-44bf-a952-929eb79ac4cb");
    const link = { click: vi.fn() };
    vi.stubGlobal("document", { createElement: () => link });
    await ready();
    fixture.api.mockResolvedValueOnce({ state: "ready", id: "recovered-id", filename: "recovered.ombbackup", expiresInMs: 2_000 })
      .mockResolvedValueOnce({ busy: false });
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() - 10 * 60_000);
    const stopPolling = fixture.effects[1]();
    try {
      await flush();
      expect(fixture.api.mock.calls[1][0]).toBe("/api/workspace-backup/export-jobs/e4238912-594a-44bf-a952-929eb79ac4cb");
      expect(render().html).toContain('href="/api/workspace-backup/download/recovered-id"');
      expect(link.click).not.toHaveBeenCalled();
      fixture.api.mockRejectedValueOnce(Object.assign(new Error("Expired"), { status: 404 })).mockResolvedValueOnce({ busy: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(render().html).not.toContain("recovered.ombbackup");
      expect(render().html).toContain("Start another export and enter your backup password");
    } finally { stopPolling?.(); vi.useRealTimers(); }
  });

  it("asks for a fresh export when the saved job is gone", async () => {
    session.set("omb-backup-export-request", "e4238912-594a-44bf-a952-929eb79ac4cb");
    await ready();
    const missing = Object.assign(new Error("Not found"), { status: 404 });
    fixture.api.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing).mockResolvedValueOnce({ busy: false });
    vi.useFakeTimers();
    const stopPolling = fixture.effects[1]();
    try {
      await flush();
      expect(render().html).toContain("Reconnecting to check your backup");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(render().html).toContain("Start another export and enter your backup password");
      expect(session.size).toBe(0);
      expect(fixture.api.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    } finally { stopPolling?.(); vi.useRealTimers(); }
  });

  it("keeps the export dialog open with its reason when the server refuses a new export", async () => {
    await ready();
    open("export");
    const passwords = render().nodes.filter((node) => node.type === "input" && node.props.type === "password");
    change(passwords[0], "correct horse battery"); change(passwords[1], "correct horse battery");
    fixture.api.mockRejectedValueOnce(Object.assign(new Error("Another backup is running"), { status: 409 }));
    submit(formOf("backup-export")); await flush();
    const html = render().html;
    expect(html).toContain('id="backup-export"');
    expect(html).toMatch(/role="alert"[^>]*>Another backup is running</);
    expect(session.size).toBe(0);
  });

  it("uploads the file in parts, validates it by a job, and requires exact REPLACE with the staged ID", async () => {
    await ready();
    const file = new File(["encrypted fixture"], "fixture.ombbackup");
    open("import");
    render().nodes.find((node) => node.props.type === "file")!.props.onChange!({ target: { files: [file] } });
    let view = render();
    change(view.nodes.filter((node) => node.props.type === "password")[0], "correct horse battery");
    fixture.api.mockResolvedValueOnce(whole(file)).mockResolvedValueOnce({ state: "ready", id: "stage-id", summary });
    submit(formOf("backup-import")); await flush();
    const [part, sent] = fixture.api.mock.calls[1];
    const uploadId = /^\/api\/workspace-backup\/uploads\/([a-f0-9-]{36})\?offset=0&total=17$/.exec(part)?.[1];
    expect(uploadId).toBeTruthy();
    expect([sent.method, sent.headers, sent.body.size, await sent.body.text()]).toEqual(["PUT", { "content-type": "application/octet-stream" }, 17, "encrypted fixture"]);
    expect(fixture.api.mock.calls[2][0]).toMatch(/^\/api\/workspace-backup\/preview-jobs\/[a-f0-9-]{36}$/);
    expect(JSON.parse(fixture.api.mock.calls[2][1].body)).toEqual({ id: uploadId, password: "correct horse battery" });
    view = render();
    const replace = () => render().nodes.find((node) => node.type === "button" && node.props.children === "Replace installation")!;
    expect(replace().props.disabled).toBe(true);
    const confirm = view.nodes.filter((node) => node.type === "input" && !node.props.type)[0];
    change(confirm, "replace"); expect(replace().props.disabled).toBe(true);
    change(confirm, "REPLACE"); expect(replace().props.disabled).toBe(false);
    fixture.api.mockResolvedValueOnce({ restartRequired: true, restoreId: "stage-id" });
    replace().props.onClick!(); await flush();
    expect(JSON.parse(fixture.api.mock.calls[3][1].body)).toEqual({ id: "stage-id", confirmation: "REPLACE" });
    expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
    expect(render().html).toContain("Fully quit MausBot");
  });

  it("does not offer a replacement after failed password validation", async () => {
    await ready();
    open("import");
    render().nodes.find((node) => node.props.type === "file")!.props.onChange!({ target: { files: [new File(["archive"], "file.ombbackup")] } });
    change(render().nodes.filter((node) => node.props.type === "password")[0], "wrong password");
    fixture.api.mockResolvedValueOnce(whole(new File(["archive"], "file.ombbackup"))).mockResolvedValueOnce({ state: "failed", error: "Wrong password" });
    submit(formOf("backup-import")); await flush();
    const html = render().html;
    expect(html).toContain('role="alert"'); expect(html).toContain("Wrong password"); expect(html).not.toContain("Replace installation");
  });

  it("says an answer that came without words as a sentence, never a bare status, and not under the other dialog", async () => {
    await ready();
    open("import");
    render().nodes.find((node) => node.props.type === "file")!.props.onChange!({ target: { files: [new File(["archive"], "file.ombbackup")] } });
    change(render().nodes.filter((node) => node.props.type === "password")[0], "correct horse battery");
    // What `api` makes of a status with no JSON behind it (a proxy's or the server's own time limit).
    fixture.api.mockRejectedValueOnce(Object.assign(new Error("413 "), { status: 413, body: {} }));
    submit(formOf("backup-import")); await flush();
    let html = render().html;
    expect(html).toMatch(/role="alert"[^>]*>The server did not finish this request \(error 413\)\. Check the connection and try again\.</);
    expect(html).not.toContain(">413 <");
    render().nodes.find((node) => node.type === "button" && node.props.children === "Cancel")!.props.onClick!();
    open("export");
    html = render().html;
    expect(html).toContain('id="backup-export"');
    expect(html).not.toContain('role="alert"');
  });

  it("reuploads the selected file if its upload or validated stage expires", async () => {
    await ready();
    const file = new File(["archive"], "file.ombbackup");
    open("import");
    render().nodes.find((node) => node.props.type === "file")!.props.onChange!({ target: { files: [file] } });
    const validate = async () => { change(render().nodes.filter((node) => node.props.type === "password")[0], "correct horse battery"); submit(formOf("backup-import")); await flush(); };
    const expired = Object.assign(new Error("Backup expired; upload again"), { status: 404 });
    fixture.api.mockResolvedValueOnce(whole(file)).mockRejectedValueOnce(expired);
    await validate();
    fixture.api.mockResolvedValueOnce(whole(file)).mockResolvedValueOnce({ state: "ready", id: "stage-old", summary });
    await validate();
    change(render().nodes.find((node) => node.type === "input" && !node.props.type)!, "REPLACE");
    fixture.api.mockRejectedValueOnce(expired);
    render().nodes.find((node) => node.type === "button" && node.props.children === "Replace installation")!.props.onClick!(); await flush();
    expect(render().html).not.toContain("Validated backup");
    fixture.api.mockResolvedValueOnce(whole(file)).mockResolvedValueOnce({ state: "ready", id: "stage-final", summary });
    await validate();
    expect(fixture.api.mock.calls.filter(([path]) => path.includes("/uploads/"))).toHaveLength(3);
    expect(render().html).toContain("Validated backup");
  });

  it("tells the server to keep nothing of an upload whose dialog is closed before it was opened", async () => {
    await ready();
    const file = new File(["archive"], "file.ombbackup");
    open("import");
    render().nodes.find((node) => node.props.type === "file")!.props.onChange!({ target: { files: [file] } });
    change(render().nodes.filter((node) => node.props.type === "password")[0], "not the password 12");
    // Whole at the server, and its check failed on the password: held there for another try.
    fixture.api.mockResolvedValueOnce(whole(file)).mockResolvedValueOnce({ state: "failed", error: "The backup password is incorrect." });
    submit(formOf("backup-import")); await flush();
    const cancelled = () => fixture.api.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([path]) => path as string);
    expect(cancelled()).toEqual([]);
    const sent = (fixture.api.mock.calls.find(([, init]) => init?.method === "PUT")![0] as string).split("?")[0];
    render().nodes.find((node) => node.type === "button" && node.props.children === "Cancel")!.props.onClick!();
    expect(cancelled()).toEqual([sent]);
    // Once, however the dialog is closed after.
    render().nodes.find((node) => node.type === "button" && node.props.children === "Cancel")?.props.onClick?.();
    expect(cancelled()).toEqual([sent]);
  });

  it("does not restore client state before restart, then replaces only the initiating browser's allowlist", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id"); storage.set("omb-drafts", "old"); storage.set("auth-token", "keep");
    fixture.api.mockResolvedValueOnce({ busy: true, pendingRestore: true });
    expect(render(true).html).not.toContain("Continue without restoring drafts");
    fixture.effects[0](); await flush();
    expect(render(true).html).toContain("Fully quit MausBot");
    expect(render(true).html).not.toContain("Continue without restoring drafts");
    expect(fixture.api).toHaveBeenCalledOnce(); expect(storage.get("omb-drafts")).toBe("old");
    fixture.values = [];
    fixture.api.mockResolvedValueOnce({ busy: false, lastRestoreId: "stage-id" }).mockResolvedValueOnce({ clientState: { "omb-drafts": "restored" } });
    render(true); fixture.effects[0](); await flush();
    expect(storage.get("omb-drafts")).toBe("restored"); expect(storage.get("auth-token")).toBe("keep");
    expect(storage.has("omb-pending-workspace-restore")).toBe(false); expect(window.location.reload).toHaveBeenCalledOnce();
  });

  it("on a server that restarts itself, waits instead of asking to quit, then carries on once the restore is installed", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id");
    fixture.api.mockResolvedValueOnce({ busy: true, pendingRestore: true, restarts: true });
    render(true); fixture.effects[0](); await flush();
    expect(render(true).html).toContain("is restarting to finish it");
    expect(render(true).html).not.toContain("Fully quit");
    vi.useFakeTimers();
    try {
      fixture.values = [];
      const view = render("cloud");
      expect(view.html).toContain("is restarting to finish it");
      expect(view.nodes.some(node => node.type === "button")).toBe(false);
      const stop = fixture.effects[0]() as () => void;
      fixture.api.mockResolvedValueOnce({ busy: true, pendingRestore: true });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(window.location.reload).not.toHaveBeenCalled();
      fixture.api.mockResolvedValueOnce({});
      await vi.advanceTimersByTimeAsync(3_000);
      expect(window.location.reload).not.toHaveBeenCalled();
      fixture.api.mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(window.location.reload).not.toHaveBeenCalled();
      fixture.api.mockResolvedValueOnce({ busy: false, pendingRestore: false, lastRestoreId: "stage-id" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(window.location.reload).toHaveBeenCalledOnce();
      expect(fixture.api.mock.calls.filter(([path, init]) => path === "/api/workspace-backup/status" && init?.timeoutMs === 10_000)).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(window.location.reload).toHaveBeenCalledOnce();
      stop();
    } finally { vi.useRealTimers(); }
    expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
  });

  it("on a server that restarts itself, says so when the restart takes much longer, and keeps waiting", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id");
    vi.useFakeTimers();
    try {
      expect(render("cloud").html).not.toContain("longer than usual");
      const stop = fixture.effects[0]() as () => void;
      fixture.api.mockRejectedValue(new Error("Server unavailable"));
      await vi.advanceTimersByTimeAsync(180_000);
      expect(render("cloud").html).toContain("longer than usual");
      expect(window.location.reload).not.toHaveBeenCalled();
      stop();
    } finally { vi.useRealTimers(); }
    expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
  });

  it("on a server that restarts itself, reloads to sign-in when the restored workspace does not know this browser", async () => {
    vi.useFakeTimers();
    try {
      render("cloud");
      const stop = fixture.effects[0]() as () => void;
      fixture.api.mockRejectedValueOnce(Object.assign(new Error("Sign in"), { status: 401 }));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(window.location.reload).toHaveBeenCalledOnce();
      stop();
    } finally { vi.useRealTimers(); }
  });

  it("offers a real desktop restart without clearing the restore marker or drafts, once only", async () => {
    const relaunch = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("window", { ...window, ogb: { relaunch } });
    storage.set("omb-pending-workspace-restore", "stage-id"); storage.set("omb-drafts", "keep");
    fixture.api.mockResolvedValueOnce({ busy: true, pendingRestore: true });
    render(true); fixture.effects[0](); await flush();
    expect(render(true).html).toContain("Restart and restore");
    expect(render(true).html).not.toContain(">Retry<");
    fixture.values = [];
    const restart = render("restart").nodes.find(node => node.type === "button")!;
    restart.props.onClick!(); restart.props.onClick!(); await flush();
    expect(relaunch).toHaveBeenCalledOnce();
    expect(render("restart").nodes.find(node => node.type === "button")!.props.disabled).toBe(true);
    expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
    expect(storage.get("omb-drafts")).toBe("keep");
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it.each([false, new Error("Fixture restart unavailable")])("keeps recovery intact and offers a retry when native restart fails (%s)", async result => {
    const relaunch = result === false ? vi.fn().mockResolvedValue(false) : vi.fn().mockRejectedValue(result);
    vi.stubGlobal("window", { ...window, ogb: { relaunch } });
    storage.set("omb-pending-workspace-restore", "stage-id");
    render("restart").nodes.find(node => node.type === "button")!.props.onClick!(); await flush();
    const view = render("restart");
    expect(view.html).toContain("Could not restart MausBot");
    expect(view.nodes.find(node => node.type === "button")!.props.disabled).toBe(false);
    expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it.each([undefined, { relaunch: vi.fn(), remoteClient: { active: true } }])("never restarts the local app for a browser or remote workspace", bridge => {
    window.ogb = bridge as Window["ogb"];
    const view = render("restart");
    expect(view.html).toContain("restart the server process");
    expect(view.html).not.toContain("Restart and restore");
    expect(view.nodes.filter(node => node.type === "button")).toHaveLength(0);
  });

  it("retains the server-status retry for browser recovery", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id");
    fixture.api.mockResolvedValueOnce({ busy: true, pendingRestore: true });
    render(true); fixture.effects[0](); await flush();
    expect(render(true).html).toContain(">Retry<");
    expect(render(true).html).not.toContain("Restart and restore");
  });

  it("never imports a different restore's browser state", async () => {
    storage.set("omb-pending-workspace-restore", "my-stage"); storage.set("omb-drafts", "keep");
    fixture.api.mockResolvedValueOnce({ busy: false, lastRestoreId: "another-stage" });
    render(true); fixture.effects[0](); await flush();
    expect(fixture.api).toHaveBeenCalledOnce();
    expect(render(true).html).toContain("Normal app");
    expect(storage.get("omb-drafts")).toBe("keep");
    expect(storage.has("omb-pending-workspace-restore")).toBe(false);
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("keeps the normal app gated and its old drafts intact on recovery failure", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id"); storage.set("omb-drafts", "keep");
    fixture.api.mockResolvedValueOnce({ busy: false, lastRestoreId: "stage-id" }).mockRejectedValueOnce(new Error("Fixture unavailable"));
    render(true); fixture.effects[0](); await flush();
    const html = render(true).html;
    expect(html).toContain("Fixture unavailable"); expect(html).toContain("Retry"); expect(html).not.toContain("Normal app");
    expect(storage.get("omb-drafts")).toBe("keep"); expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it.each([401, 403])("explicitly returns to normal bootstrap after a %s without changing browser state", async (status) => {
    storage.set("omb-pending-workspace-restore", "stage-id");
    storage.set("omb-drafts", "keep drafts"); storage.set("omb-draft-attachments", "keep attachments");
    storage.set("omb-skin", "keep preferences"); storage.set("auth-token", "keep session");
    const before = new Map(storage);
    if (status === 403) fixture.api.mockResolvedValueOnce({ busy: false, lastRestoreId: "stage-id" });
    fixture.api.mockRejectedValueOnce(Object.assign(new Error("Sign-in required"), { status }));
    render(true); fixture.effects[0](); await flush();
    const view = render(true);
    expect(view.html).toContain("Retry"); expect(view.html).toContain("This does not undo the installation restore.");
    expect(view.html).not.toContain("Normal app");
    expect(storage).toEqual(before); expect(window.location.reload).not.toHaveBeenCalled();
    view.nodes.find((node) => node.type === "button" && node.props.children === "Continue without restoring drafts")!.props.onClick!();
    before.delete("omb-pending-workspace-restore");
    expect(storage).toEqual(before);
    expect(window.location.reload).toHaveBeenCalledOnce();
    expect(render(true).html).not.toContain("Normal app"); // bootstrap, not a direct authentication bypass
    expect(fixture.api).toHaveBeenCalledTimes(status === 401 ? 1 : 2);
  });

  it("keeps recovery gated if its marker cannot be cleared", async () => {
    storage.set("omb-pending-workspace-restore", "stage-id"); storage.set("omb-drafts", "keep");
    fixture.api.mockRejectedValueOnce(new Error("Sign-in required"));
    render(true); fixture.effects[0](); await flush();
    vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("Storage unavailable"); });
    render(true).nodes.find((node) => node.type === "button" && node.props.children === "Continue without restoring drafts")!.props.onClick!();
    expect(render(true).html).toContain("Storage unavailable"); expect(render(true).html).not.toContain("Normal app");
    expect(storage.get("omb-drafts")).toBe("keep"); expect(storage.get("omb-pending-workspace-restore")).toBe("stage-id");
    expect(window.location.reload).not.toHaveBeenCalled();
  });
});

const CLOUD = { name: "My Cloud", kind: "cloud" as const, color: null, named: true };
const COMPUTER = { name: "This computer", kind: "computer" as const, color: null, named: false };
const TEAM = { name: "Acme", kind: "team" as const, color: null, named: true };
const roster = { bots: new Map([["vic", "Vic"], ["eric", "Eric"], ["mike", "Mike"]]), groups: new Map<string, string>() };
const OLD_BUSY_LINE = "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.";
const node = (attribute: string, value = "") => render().nodes.find((one) => (one.props as Record<string, unknown>)[attribute] === value);
async function readyWith(status: Record<string, unknown>) { fixture.api.mockResolvedValueOnce(status); render(); fixture.effects[0](); await flush(); }
const typePassword = () => {
  const passwords = render().nodes.filter((one) => one.type === "input" && one.props.type === "password");
  change(passwords[0], "correct horse battery"); change(passwords[1], "correct horse battery");
};
const posts = () => fixture.api.mock.calls.filter(([, init]) => init?.method === "POST");

describe("Settings full backups: where and what it waits for", () => {
  it("says which place a backup is of and an import goes onto, on a Cloud's page", async () => {
    settingsProps = { place: CLOUD, roster };
    await readyWith({ busy: false, reasons: [] });
    let html = render().html;
    expect(html).toContain("This saves a backup of My Cloud.");
    expect(html).toContain("This restores the backup onto My Cloud.");
    open("import");
    html = render().html;
    expect(html).toMatch(/data-backup-place="import"[^>]*>This restores the backup onto My Cloud\.</);
    expect(html).not.toContain("this computer");
  });

  it("says this computer on the computer's own page, and the workspace's name when it has one", async () => {
    settingsProps = { place: COMPUTER, roster };
    await readyWith({ busy: false, reasons: [] });
    open("export");
    let html = render().html;
    expect(html).toContain("This saves a backup of this computer.");
    expect(html).toMatch(/data-backup-place="export"[^>]*>This saves a backup of this computer\.</);
    expect(html).toContain("This restores the backup onto this computer.");
    settingsProps = { place: { ...COMPUTER, name: "Work", named: true }, roster };
    html = render().html;
    expect(html).toContain("This restores the backup onto Work.");
  });

  it("on this computer's page names the place the header names: a workspace with its own folder or a named profile by its name", async () => {
    const cases: Array<[Parameters<typeof computerPagePlace>[0], string, string]> = [
      // This computer itself, before and after main says so, and a profile that keeps the computer's name.
      [null, "This saves a backup of this computer.", "This restores the backup onto this computer."],
      [{ local: true, name: "This computer" }, "This saves a backup of this computer.", "This restores the backup onto this computer."],
      [{ local: true, name: "This computer", profile: "default" }, "This saves a backup of this computer.", "This restores the backup onto this computer."],
      // A workspace of its own data folder: the header says "For APRS Chat", and so must the REPLACE dialog.
      [{ local: true, name: "APRS Chat", localPath: "/Users/me/APRS Chat" }, "This saves a backup of APRS Chat.", "This restores the backup onto APRS Chat."],
      [{ local: true, name: "Work", profile: "work", profileName: "Work" }, "This saves a backup of Work.", "This restores the backup onto Work."],
    ];
    for (const [state, exported, imported] of cases) {
      fixture.values = []; fixture.refs = [];
      settingsProps = { place: computerPagePlace(state), roster };
      await readyWith({ busy: false, reasons: [] });
      const html = render().html;
      expect(html, JSON.stringify(state)).toContain(exported);
      expect(html, JSON.stringify(state)).toContain(imported);
      open("import");
      expect(render().html).toMatch(new RegExp(`data-backup-place="import"[^>]*>${imported.replace(/\./g, "\\.")}<`));
    }
  });

  it("names what it waits for in the quiet hint colour before anyone clicks, and offers to export when they finish", async () => {
    settingsProps = { place: CLOUD, roster };
    await readyWith({ busy: false, reasons: [{ kind: "turn", botId: "vic", waitingOnPerson: false }, { kind: "turn", botId: "eric", waitingOnPerson: true }, { kind: "turn", botId: "mike", waitingOnPerson: true }] });
    const html = render().html;
    expect(html).toMatch(/role="status" data-backup-busy="waiting" class="block break-words">Waiting for Vic to finish, and for your answer to Eric and Mike\.</);
    expect(html).not.toContain("text-danger");
    expect(html).toContain("Export when they finish");
  });

  it("falls back to a count on a team for bots the page may not name, and says someone's answer there", async () => {
    settingsProps = { place: TEAM, roster };
    await readyWith({ busy: false, reasons: [{ kind: "turn", botId: "eric", waitingOnPerson: true }, { kind: "unseen", count: 2 }] });
    expect(render().html).toContain("Waiting for 2 bots to finish, and for someone to answer Eric.");
  });

  it("says background work alone plainly", async () => {
    await readyWith({ busy: false, reasons: [{ kind: "background" }] });
    expect(render().html).toContain("Finishing background work. Try again in a moment.");
  });

  it("turns the line red only for the person just refused, in place of the old sentence", async () => {
    settingsProps = { place: CLOUD, roster };
    await readyWith({ busy: false, reasons: [] });
    open("export");
    typePassword();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    submit(formOf("backup-export")); await flush();
    const reasons = [{ kind: "turn", botId: "vic", waitingOnPerson: false }];
    fixture.api.mockResolvedValueOnce({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy", reasons }).mockResolvedValueOnce({ busy: false, reasons });
    render();
    const stop = fixture.effects[1]();
    try {
      await flush();
      const html = render().html;
      expect(html).toMatch(/role="alert" data-backup-busy="refused" class="block break-words text-danger">Waiting for Vic to finish\.</);
      expect(html).not.toContain(OLD_BUSY_LINE);
    } finally { (stop as (() => void) | undefined)?.(); }
  });

  it("keeps a refusal in sight when the workspace has nothing left to name by the time it is told", async () => {
    await readyWith({ busy: false, reasons: [] });
    open("export");
    typePassword();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    submit(formOf("backup-export")); await flush();
    fixture.api.mockResolvedValueOnce({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy", reasons: [{ kind: "background" }] }).mockResolvedValueOnce({ busy: false, reasons: [] });
    render();
    const stop = fixture.effects[1]();
    try {
      await flush();
      expect(render().html).toMatch(/role="alert" data-backup-busy="refused"[^>]*>Finishing background work\. Try again in a moment\.</);
    } finally { (stop as (() => void) | undefined)?.(); }
  });

  it("says a restore's refusal in red in its own step, and never an export's refused before", async () => {
    settingsProps = { place: CLOUD, roster };
    await readyWith({ busy: false, reasons: [] });
    // An export refused first: red in the row only.
    open("export");
    typePassword();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    submit(formOf("backup-export")); await flush();
    const reasons = [{ kind: "turn", botId: "vic", waitingOnPerson: false }];
    fixture.api.mockResolvedValueOnce({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy", reasons }).mockResolvedValueOnce({ busy: false, reasons });
    render();
    const stop = fixture.effects[1]() as (() => void) | undefined;
    await flush();
    stop?.();
    // Then the restore step of an uploaded backup.
    const file = new File(["encrypted fixture"], "fixture.ombbackup");
    open("import");
    render().nodes.find((one) => one.props.type === "file")!.props.onChange!({ target: { files: [file] } });
    change(render().nodes.filter((one) => one.props.type === "password")[0], "correct horse battery");
    fixture.api.mockResolvedValueOnce(whole(file)).mockResolvedValueOnce({ state: "ready", id: "stage-id", summary });
    submit(formOf("backup-import")); await flush();
    const restoreStep = () => { const html = render().html; return html.slice(html.indexOf("Type REPLACE to confirm")); };
    expect(restoreStep()).not.toContain("Waiting for Vic to finish.");
    change(render().nodes.filter((one) => one.type === "input" && !one.props.type)[0], "REPLACE");
    fixture.api.mockRejectedValueOnce(Object.assign(new Error(OLD_BUSY_LINE), { status: 409, body: { error: OLD_BUSY_LINE, code: "workspace-busy", reasons } }));
    render().nodes.find((one) => one.type === "button" && one.props.children === "Replace installation")!.props.onClick!(); await flush();
    expect(restoreStep()).toMatch(/role="alert"[^>]*>Waiting for Vic to finish\.</);
  });

  it("looks again less often after looks that failed, and as usual once one works", async () => {
    expect([0, 1, 2, 3, 4, 10].map(statusPollDelay)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    await readyWith({ busy: false, reasons: [{ kind: "background" }] });
    vi.useFakeTimers();
    try {
      const looks = () => fixture.api.mock.calls.filter(([path]) => path === "/api/workspace-backup/status").length;
      const before = looks();
      fixture.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ busy: false, reasons: [{ kind: "background" }] }).mockResolvedValue({ busy: false, reasons: [{ kind: "background" }] });
      render();
      const stop = fixture.effects[2]() as () => void;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(looks() - before).toBe(1);
      // Failed: the next look waits ten seconds, not five.
      await vi.advanceTimersByTimeAsync(9_000);
      expect(looks() - before).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(looks() - before).toBe(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(looks() - before).toBe(3);
      stop();
    } finally { vi.useRealTimers(); fixture.api.mockReset(); }
  });

  it("shows today's line from an older server, and offers no wait", async () => {
    await readyWith({ busy: false });
    expect(render().html).not.toContain("data-backup-busy");
    expect(render().html).not.toContain("Export when they finish");
    open("export");
    typePassword();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    submit(formOf("backup-export")); await flush();
    fixture.api.mockResolvedValueOnce({ state: "failed", error: OLD_BUSY_LINE }).mockResolvedValueOnce({ busy: false });
    render();
    const stop = fixture.effects[1]();
    try {
      await flush();
      expect(render().html).toMatch(new RegExp(`role="alert"[^>]*>${OLD_BUSY_LINE.replace(/[.,]/g, "\\$&")}<`));
    } finally { (stop as (() => void) | undefined)?.(); }
  });
});

describe("Settings full backups: export when they finish", () => {
  async function armed() {
    settingsProps = { place: CLOUD, roster };
    await readyWith({ busy: false, reasons: [{ kind: "turn", botId: "vic", waitingOnPerson: false }] });
    node("data-backup-export-wait")!.props.onClick!();
    expect(render().html).toMatch(/type="submit"[^>]*>Export when they finish</);
    typePassword();
    submit(formOf("backup-export")); await flush();
  }

  it("asks for the password up front, then starts one export as soon as the workspace is quiet", async () => {
    await armed();
    expect(posts()).toHaveLength(0);
    let html = render().html;
    expect(html).toContain("Will export when your bots finish.");
    expect(html).not.toContain('id="backup-export"');
    expect(html).not.toContain("Export when they finish");
    vi.useFakeTimers();
    try {
      // Still busy at the first look, quiet at the second; a waiting page asks even while out of sight.
      fixture.api.mockResolvedValueOnce({ busy: false, reasons: [{ kind: "turn", botId: "vic", waitingOnPerson: false }] }).mockResolvedValueOnce({ busy: false, reasons: [] });
      render();
      const stop = fixture.effects[2]() as () => void;
      await vi.advanceTimersByTimeAsync(5_000);
      render(); fixture.effects[3](); await flush();
      expect(posts()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(5_000);
      stop();
      expect(fixture.api.mock.calls.filter(([path]) => path === "/api/workspace-backup/status").at(-1)![1]).toMatchObject({ background: false });
      fixture.api.mockResolvedValueOnce({ state: "running" });
      render(); fixture.effects[3](); await flush();
      render(); fixture.effects[3](); await flush();
      expect(posts()).toHaveLength(1);
      expect(JSON.parse(posts()[0][1].body)).toMatchObject({ password: "correct horse battery" });
      html = render().html;
      expect(html).toContain("Creating encrypted backup");
      expect(html).not.toContain("Will export when your bots finish.");
    } finally { vi.useRealTimers(); }
  });

  it("goes back to waiting when the gate finds a turn started meanwhile, without a red refusal", async () => {
    await armed();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    fixture.values[0] = { busy: false, reasons: [] };
    render(); fixture.effects[3](); await flush();
    expect(posts()).toHaveLength(1);
    const reasons = [{ kind: "turn", botId: "eric", waitingOnPerson: false }];
    fixture.api.mockResolvedValueOnce({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy", reasons }).mockResolvedValueOnce({ busy: false, reasons });
    render();
    const stop = fixture.effects[1]();
    try {
      await flush();
      const html = render().html;
      expect(html).toContain("Will export when your bots finish.");
      expect(html).toMatch(/data-backup-busy="waiting"[^>]*>Waiting for Eric to finish\.</);
      expect(html).not.toContain("text-danger");
    } finally { (stop as (() => void) | undefined)?.(); }
  });

  it("stops on Cancel and when the page closes, and never starts after", async () => {
    await armed();
    node("data-backup-wait-cancel")!.props.onClick!();
    expect(render().html).not.toContain("Will export when your bots finish.");
    fixture.values[0] = { busy: false, reasons: [] };
    render(); fixture.effects[3](); await flush();
    expect(posts()).toHaveLength(0);
    await armed();
    render();
    (fixture.effects[4]() as () => void)();
    fixture.values[0] = { busy: false, reasons: [] };
    render(); fixture.effects[3](); await flush();
    expect(posts()).toHaveLength(0);
  });

  it("gives up after 30 minutes with a plain line", async () => {
    vi.useFakeTimers();
    try {
      await armed();
      vi.setSystemTime(Date.now() + 30 * 60_000);
      render(); fixture.effects[3](); await flush();
      const html = render().html;
      expect(html).toContain("Your bots were still busy after 30 minutes, so no backup was made. Try again later.");
      expect(posts()).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("sends coreOnly when the core-only backup checkbox is selected and previews core-only scope", async () => {
    await ready();
    open("export");
    let view = render();
    const passwords = view.nodes.filter((node) => node.type === "input" && node.props.type === "password");
    change(passwords[0], "correct horse battery");
    change(passwords[1], "correct horse battery");
    const checkbox = view.nodes.find((node) => (node.props as Record<string, unknown>)["data-backup-core-only"] === "")!;
    checkbox.props.onChange!({ target: { checked: true } });
    view = render();
    fixture.api.mockResolvedValueOnce({ state: "running" });
    submit(formOf("backup-export"));
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    const [, init] = fixture.api.mock.calls[1];
    expect(JSON.parse(init.body)).toEqual({
      password: "correct horse battery",
      clientState: {},
      coreOnly: true,
    });

    const corePreview = renderToStaticMarkup(createElement(WorkspaceBackupSummaryView, {
      summary: { ...summary, scope: "core-only" },
    }));
    expect(corePreview).toContain('data-backup-scope="core-only"');
    expect(corePreview).toContain("keeps existing conversation work folders and private desktop home folders in place");
  });

  it("shows chunked progress with Pause/Cancel controls, pauses, and resumes in-process", async () => {
    const reqId = "11111111-1111-4111-8111-111111111111";
    const running = {
      state: "running", resumable: true,
      progress: { phase: "packing", scannedEntries: 120_000, packedEntries: 40_000, totalEntries: 120_000, completedChunks: 8, totalChunks: 24, bytesProcessed: 1024, totalBytes: 3072, warningsCount: 0 },
    };
    fixture.api.mockResolvedValueOnce({ busy: false, activeExport: { requestId: reqId, status: running } });
    render(); fixture.effects[0](); await flush();
    const html = render().html;
    expect(html).toContain("33% (8/24 batches)");
    expect(html).toContain("data-backup-export-pause");
    expect(html).toContain("data-backup-export-cancel");

    fixture.api.mockResolvedValueOnce({ ...running, state: "paused" });
    render().nodes.find((n) => (n.props as Record<string, unknown>)["data-backup-export-pause"] === "")!.props.onClick!();
    await flush();
    expect(fixture.api).toHaveBeenLastCalledWith(`/api/workspace-backup/export-jobs/${reqId}/pause`, expect.objectContaining({ method: "POST" }));
    const pausedHtml = render().html;
    expect(pausedHtml).toContain("Backup paused (8/24 batches completed).");
    expect(pausedHtml).toContain("data-backup-export-resume");

    render();
    const depsBeforeResume = [...(fixture.effectDeps[1] ?? [])];
    fixture.api.mockResolvedValueOnce(running);
    render().nodes.find((n) => (n.props as Record<string, unknown>)["data-backup-export-resume"] === "")!.props.onClick!();
    await flush();
    expect(fixture.api).toHaveBeenLastCalledWith(`/api/workspace-backup/export-jobs/${reqId}/resume`, expect.objectContaining({ method: "POST", body: "{}" }));
    // Poll effect dependencies must change on Resume so React 18/19 restarts polling without dropping exportRequest.
    render();
    expect(fixture.effectDeps[1]).not.toEqual(depsBeforeResume);
    fixture.api.mockResolvedValueOnce({ state: "ready", id: "archive-id", filename: "OpenMausBot-2026-12-22.ombbackup", expiresInMs: 60_000 }).mockResolvedValueOnce({ busy: false });
    const link = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: () => link, body: { append: vi.fn() } });
    fixture.effects[1]();
    await flush();
    expect(fixture.api).toHaveBeenCalledWith(`/api/workspace-backup/export-jobs/${reqId}`, expect.objectContaining({ background: true }));
    expect(link.click).toHaveBeenCalledTimes(1);
  });

  it("prompts for the backup password when resuming a paused_needs_key export after restart and supports Discard", async () => {
    const reqId = "22222222-2222-4222-8222-222222222222";
    const interrupted = {
      state: "paused_needs_key", resumable: true,
      progress: { phase: "packing", scannedEntries: 150_000, packedEntries: 60_000, totalEntries: 150_000, completedChunks: 12, totalChunks: 30, bytesProcessed: 100, totalBytes: 250, warningsCount: 0 },
    };
    fixture.api.mockResolvedValueOnce({ busy: false, activeExport: { requestId: reqId, status: interrupted } });
    render(); fixture.effects[0](); await flush();
    expect(render().html).toContain("Backup paused after a restart (12/30 batches completed).");

    render().nodes.find((n) => (n.props as Record<string, unknown>)["data-backup-export-resume"] === "")!.props.onClick!();
    let view = render();
    expect(view.html).toContain('id="backup-resume"');
    const pwInput = view.nodes.find((n) => n.type === "input" && n.props.type === "password")!;
    change(pwInput, "correct horse battery");
    fixture.api.mockResolvedValueOnce({ ...interrupted, state: "running" });
    submit(formOf("backup-resume"));
    await flush();
    expect(fixture.api).toHaveBeenLastCalledWith(`/api/workspace-backup/export-jobs/${reqId}/resume`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ password: "correct horse battery" }),
    }));
    expect([...storage.values()]).not.toContain("correct horse battery");

    fixture.api.mockResolvedValueOnce({ state: "cancelled" }).mockResolvedValueOnce({ busy: false });
    render().nodes.find((n) => (n.props as Record<string, unknown>)["data-backup-export-cancel"] === "")!.props.onClick!();
    await flush();
    expect(fixture.api).toHaveBeenCalledWith(`/api/workspace-backup/export-jobs/${reqId}`, expect.objectContaining({ method: "DELETE" }));
  });
});
