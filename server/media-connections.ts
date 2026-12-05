import { MEDIA_CONNECTIONS, type MediaConnection } from "../shared/media-connections.ts";

type Keyed = { key?: string };

/** The parts of `config.json` a connection's key can be saved in. */
export interface ConnectionCredentials {
  openai?: Keyed;
  openrouter?: Keyed;
  xai?: Keyed;
  modelgo?: Keyed;
  tts?: { geminiKey?: string };
  imageGen?: { geminiKey?: string };
}

/** Where each connection's key is saved; the first one saved is used. Gemini has no chat row, so its key is the one saved
 * for voices or, failing that, the one saved for images. */
const SAVED: Record<MediaConnection, (cfg: ConnectionCredentials) => ReadonlyArray<string | undefined>> = {
  openai: (cfg) => [cfg.openai?.key],
  gemini: (cfg) => [cfg.tts?.geminiKey, cfg.imageGen?.geminiKey],
  openrouter: (cfg) => [cfg.openrouter?.key],
  xai: (cfg) => [cfg.xai?.key],
  modelgo: (cfg) => [cfg.modelgo?.key],
};

export function connectionKey(cfg: ConnectionCredentials, connection: MediaConnection): string {
  return SAVED[connection](cfg).map((key) => key?.trim()).find(Boolean) ?? "";
}

/** A media provider's key: the connection it inherits from, and the key saved for that one feature, which wins when present. */
export interface KeySource<Cfg extends ConnectionCredentials = ConnectionCredentials> {
  ownKey?: (cfg: Cfg) => string | undefined;
  connection?: MediaConnection;
}

export function mediaKey<Cfg extends ConnectionCredentials>(cfg: Cfg, source: KeySource<Cfg>): string {
  return source.ownKey?.(cfg)?.trim() || (source.connection ? connectionKey(cfg, source.connection) : "");
}

/** Which connections have a key, for Settings; never the keys. */
export function connectionStatus(cfg: ConnectionCredentials): Record<MediaConnection, boolean> {
  return Object.fromEntries(MEDIA_CONNECTIONS.map((connection) => [connection, Boolean(connectionKey(cfg, connection))])) as Record<MediaConnection, boolean>;
}
