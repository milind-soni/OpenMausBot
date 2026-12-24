import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const f = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = f.index++;
    if (!(index in f.values)) f.values[index] = initial;
    return [f.values[index], (next: unknown) => { f.values[index] = next; }];
  },
}));
const store = vi.hoisted(() => ({ instances: [] as unknown[], dispatch: vi.fn(), refreshInstances: vi.fn() }));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { instances: store.instances }, dispatch: store.dispatch, refreshInstances: store.refreshInstances }),
}));
// The sign-in cards themselves have their own tests (ClaudeSignIn, DeviceSignIn, EngineSetup).
vi.mock("@/components/EngineSetup", () => ({
  EngineSetup: ({ instance }: { instance: InstanceInfo }) => createElement("div", { "data-engine-setup": instance.instanceId }),
}));
import { CloudEngineSignIn, cloudEngine } from "./CloudEngineSignIn";

type Node = ReactElement<{ children?: ReactNode; onClick?: () => void; "data-cloud-choice"?: string }>;
function nodes(value: ReactNode): Node[] {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
}
function render() {
  f.index = 0;
  let tree: ReactNode;
  function Capture() { tree = CloudEngineSignIn(); return tree; }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, nodes: nodes(tree) };
}
const choose = (id: string) => {
  const choice = render().nodes.find((node) => node.props["data-cloud-choice"] === id)!;
  nodes(choice).find((node) => node.type === "button")!.props.onClick!();
};

const engine = (instanceId: string, driverKind: string, method: "paste-code" | "device-code", extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind, displayName: driverKind === "codex" ? "Codex" : driverKind === "grokBuild" ? "Grok Build" : "Claude", access: "subscription",
  snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] }, authentication: { method },
  ...extra,
} as InstanceInfo);
const claude = engine("claude", "claudeAgent", "paste-code");
const codex = engine("codex", "codex", "device-code");

beforeEach(() => {
  f.values = [];
  store.instances = [claude, codex];
  store.dispatch.mockReset();
  store.refreshInstances.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", {});
  setLocale("en");
});

it("offers the three ways in and says plainly whose plan limits apply", () => {
  const { html } = render();
  expect(html).toContain("data-cloud-sign-in");
  for (const label of ["Claude", "Use your Claude subscription.", "ChatGPT", "Use your ChatGPT plan with Codex.", "Use an API key"]) expect(html).toContain(label);
  expect(html).toContain("plan&#x27;s limits apply to bots that work around the clock");
  expect(html).toContain("Anthropic&#x27;s Claude Max plan or an API key works best");
  expect(html).not.toMatch(/included/i);
  expect(html).not.toContain("data-engine-setup");
});

it("opens the existing paste-code and device-code sign-ins on this server's own engines", () => {
  choose("claude");
  expect(render().html).toContain('data-engine-setup="claude"');
  choose("codex");
  const { html } = render();
  expect(html).toContain('data-engine-setup="codex"');
  expect(html).not.toContain('data-engine-setup="claude"');
  expect(store.dispatch).not.toHaveBeenCalled();
});

it("sends an API key to the existing model-provider keys in Settings → API keys", () => {
  choose("api-key");
  expect(store.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleAppSettings", open: true, section: "connections" });
});

it("picks the person's own engine, never a local-model or read-only one, and says when there is none", () => {
  const local = engine("claude-local", "claudeAgent", "paste-code", { access: "custom" });
  const company = engine("company.acme.anthropic", "claudeAgent", "paste-code", { readOnly: true });
  expect(cloudEngine([local, company, claude], "claudeAgent")).toBe(claude);
  expect(cloudEngine([local, company], "claudeAgent")).toBeUndefined();
  store.instances = [codex];
  choose("claude");
  expect(render().html).toContain("isn&#x27;t available in the Cloud yet");
});

it("offers Grok Build as a third choice, and opens its link sign-in", () => {
  const grok = engine("grokBuild", "grokBuild", "device-code");
  store.instances = [claude, codex, grok];
  const { html } = render();
  for (const label of ["Claude", "ChatGPT", "Grok Build", "Use your Grok Build plan.", "Use an API key"]) expect(html).toContain(label);
  expect(html.indexOf('data-cloud-choice="grok"')).toBeGreaterThan(html.indexOf('data-cloud-choice="codex"'));
  expect(html.indexOf('data-cloud-choice="grok"')).toBeLessThan(html.indexOf('data-cloud-choice="api-key"'));
  expect(html).toContain("grid-cols-3");
  choose("grok");
  expect(render().html).toContain('data-engine-setup="grokBuild"');
});

it("offers OpenCode next to Claude and ChatGPT before it is installed, and opens its install on this server", () => {
  const openCode = engine("opencodeGo", "opencodeGo", "device-code", { displayName: "OpenCode", authentication: undefined,
    snapshot: { state: "unavailable" }, install: { docsUrl: "https://opencode.ai/docs/", server: { standalone: { version: "1", downloadBytes: 1 } } } });
  store.instances = [claude, codex, openCode];
  const { html } = render();
  for (const label of ["OpenCode", "Free models, no account needed."]) expect(html).toContain(label);
  expect(html.indexOf('data-cloud-choice="opencode"')).toBeGreaterThan(html.indexOf('data-cloud-choice="codex"'));
  expect(html).toContain("grid-cols-3");
  choose("opencode");
  expect(render().html).toContain('data-engine-setup="opencodeGo"');
  // With Grok Build as well, four tiles in two rows, Grok Build last.
  store.instances = [claude, codex, openCode, engine("grokBuild", "grokBuild", "device-code")];
  f.values = [];
  const four = render().html;
  expect(four).toContain("grid-cols-2");
  expect(four.indexOf('data-cloud-choice="grok"')).toBeGreaterThan(four.indexOf('data-cloud-choice="opencode"'));
});

it("leaves Grok Build out where it cannot run on this Cloud computer", () => {
  store.instances = [claude, codex, engine("grokBuild", "grokBuild", "device-code", { snapshot: { state: "unavailable", reason: "Grok Build's engine files are missing from this install." } })];
  const { html } = render();
  expect(html).not.toContain('data-cloud-choice="grok"');
  expect(html).toContain("grid-cols-2");
  expect(html).toContain("Use an API key");
});

it("says a Claude connected through an API key runs on that key, not on a subscription", () => {
  store.instances = [engine("claude", "claudeAgent", "paste-code", { snapshot: { state: "available", authenticated: true, account: { method: "api-key" } } }), codex];
  const keyed = render().html;
  expect(keyed).toContain("Runs on your API key.");
  expect(keyed).not.toContain("Use your Claude subscription.");
  store.instances = [engine("claude", "claudeAgent", "paste-code", { snapshot: { state: "available", authenticated: true, account: { method: "login", email: "a@example.test" } } }), codex];
  f.values = [];
  expect(render().html).toContain("Use your Claude subscription.");
});
