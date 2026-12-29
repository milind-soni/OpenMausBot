// The keys file of one tenant installation, as `openmausbot platform --out` writes it and the app downloads it: one
// format, so a backend reads either.
export interface PlatformKeys {
  botId: string;
  id: string;
  tenant: string;
  endpoint: string;
  key: string;
  workerKey: string;
  monitorKey: string;
}

export function platformKeysText({ botId, id, tenant, endpoint, key, workerKey, monitorKey }: PlatformKeys): string {
  return JSON.stringify({ botId, id, tenant, endpoint, key, workerKey, monitorKey }, null, 2) + "\n";
}
