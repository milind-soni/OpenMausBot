import { t } from "@/lib/i18n";

export async function flushThreadSettings<T>(
  botSave: Promise<T>,
  writes: ReadonlyMap<string, { botId: string; updatesDefault: boolean; execution: Promise<unknown> }>,
  botId: string,
  threadId: string,
): Promise<T> {
  const pending = [...writes].filter(([id, write]) => write.botId === botId && (id === threadId || write.updatesDefault));
  const [saved] = await settingsSaved(Promise.all([botSave, ...pending.map(([, write]) => write.execution)] as const));
  return saved;
}

/** As long as one save may take (`saveSettings`), so a single slow save still ends in a sent message. */
export const SETTINGS_WAIT_MS = 30_000;

/** Work starts under the settings changed before it. When `saves` fail or take too long it is refused, and never starts later. */
export async function settingsSaved<T>(saves: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, refuse) => {
    timer = setTimeout(() => refuse(new DOMException("Settings are still being saved", "TimeoutError")), SETTINGS_WAIT_MS);
  });
  try {
    return await Promise.race([saves, late]);
  } catch (error) {
    throw (error as { name?: unknown } | null)?.name === "TimeoutError" ? new Error(t("approvalMode.settingsNotSaved")) : error;
  } finally {
    clearTimeout(timer);
  }
}
