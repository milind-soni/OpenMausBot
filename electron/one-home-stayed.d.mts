export function stayedProfile(value: unknown): string | null;
export function repairStayed(deps: {
  journal: { read(): unknown; write(value: unknown): void };
  keep: { write(value: unknown): void };
  place: { read(): unknown };
  dataDir(): string;
  fs?: typeof import("node:fs");
  now?(): number;
  log?(line: string): void;
}): boolean;
