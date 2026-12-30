import type { AgentSessionProvider } from "./provider.ts";
import type { AgentSessionAgent, AgentSessionDescriptor } from "./types.ts";

/** Registry of all local terminal agents whose sessions can be listed, searched, and imported. */
export class AgentSessionRegistry {
  private readonly byId = new Map<string, AgentSessionProvider<any>>();
  private readonly byDriver = new Map<string, AgentSessionProvider<any>[]>();

  constructor(providers: readonly AgentSessionProvider<any>[] = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: AgentSessionProvider<any>): void {
    this.byId.set(provider.id, provider);
    for (const driver of provider.nativeDriverKinds) {
      const list = this.byDriver.get(driver);
      if (!list) {
        this.byDriver.set(driver, [provider]);
      } else if (!list.some((existing) => existing.id === provider.id)) {
        list.push(provider);
      }
    }
  }

  get(agent: string): AgentSessionProvider<any> | undefined {
    return this.byId.get(agent);
  }

  has(agent: string): agent is AgentSessionAgent {
    return this.byId.has(agent);
  }

  forDriver(driverKind: string): AgentSessionProvider<any> | undefined {
    return this.byDriver.get(driverKind)?.[0];
  }

  allForDriver(driverKind: string): readonly AgentSessionProvider<any>[] {
    return this.byDriver.get(driverKind) ?? [];
  }

  ids(): AgentSessionAgent[] {
    return [...this.byId.keys()] as AgentSessionAgent[];
  }

  descriptors(): AgentSessionDescriptor[] {
    return this.all().map((provider) => ({ id: provider.id, label: provider.displayName }));
  }

  describeSupported(): string {
    const names = this.all().map((provider) => provider.displayName);
    if (names.length === 0) return "a supported agent";
    if (names.length === 1) return names[0]!;
    if (names.length === 2) return `${names[0]} or ${names[1]}`;
    return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
  }

  all(): AgentSessionProvider<any>[] {
    return [...this.byId.values()];
  }
}
