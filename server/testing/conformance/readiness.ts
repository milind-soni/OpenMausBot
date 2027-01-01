import type { Findings } from "./contracts.ts";

export class Mounts {
  private readonly findings: Findings;
  private readonly receipts = new Map<string, boolean>();
  private readonly eager = new Set<string>();
  private readonly servers = new Set<string>();
  generation = 0;

  constructor(findings: Findings) {
    this.findings = findings;
  }

  has(server: string) {
    return this.servers.has(server);
  }

  bind(gen: number, eager: string[], lazy: string[], index: number) {
    if (gen <= this.generation || eager.some(name => lazy.includes(name))) this.findings.fail("L1.1", index);
    this.generation = gen;
    this.receipts.clear();
    this.eager.clear();
    this.servers.clear();
    for (const name of eager) this.eager.add(name);
    for (const name of [...eager, ...lazy]) this.servers.add(name);
  }

  record(gen: number, server: string, ready: boolean | null, index: number) {
    if (gen !== this.generation || !this.servers.has(server)) this.findings.fail("L1.1", index);
    else if (ready === null) this.receipts.delete(server);
    else this.receipts.set(server, ready);
  }

  prompt(gen: number, index: number) {
    if (this.generation && gen !== this.generation) this.findings.fail("L1.1", index);
    for (const server of this.eager) this.use(gen, server, index);
  }

  use(gen: number, server: string, index: number) {
    if (gen !== this.generation || !this.servers.has(server)) this.findings.fail("L1.1", index);
    else if (!this.receipts.has(server)) this.findings.gap("L1.3", index);
    else if (!this.receipts.get(server)) this.findings.fail("L1.3", index);
  }
}
