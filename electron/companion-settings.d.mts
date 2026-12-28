export function companionDevicesFile(env?: Record<string, string | undefined>, home?: string): string;
export function readPairedDevices(file?: string): Array<{ id?: unknown; tokenHash?: unknown } | null> | null;
