import { engineImageTool, signInWithoutPictures } from "../../shared/engine-images";
import { activeLocale, t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const listOf = (parts: string[]) => new Intl.ListFormat(activeLocale(), { type: "conjunction" }).format([...new Set(parts)]);

/** One line per kind of signed-in AI: which make pictures with their own tool, and which need a provider here. */
export function imageEngineLines(instances: readonly InstanceInfo[], providerReady: boolean): string[] {
  const names = (engine: "codex" | "grok") => instances.filter((instance) => engineImageTool(instance)?.engine === engine).map((instance) => instance.displayName);
  const codex = names("codex"), grok = names("grok");
  const without = providerReady ? [] : instances.filter(signInWithoutPictures).map((instance) => instance.displayName);
  return [
    ...(codex.length ? [t("imageGen.engine.codex", { names: listOf(codex) })] : []),
    ...(grok.length ? [t("imageGen.engine.grok", { names: listOf(grok) })] : []),
    ...(without.length ? [t("imageGen.engine.none", { names: listOf(without) })] : []),
  ];
}
