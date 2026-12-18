import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

const layouts = [
  ["whisper", ["MelSpectrogram", "AudioEncoder", "TextDecoder"], ["tokenizer.json", "tokenizer_config.json"]],
  ["parakeet", ["Preprocessor", "Encoder", "Decoder", "JointDecisionv3"], ["parakeet_vocab.json", "config.json"]],
];

function readable(file) {
  const stat = lstatSync(file);
  accessSync(file, constants.R_OK);
  return stat.isFile() && stat.size > 0;
}

/** External model folders must stay outside the tree the installer replaces and deletes. */
export function externalVoice(folder, managed) {
  try {
    if (!path.isAbsolute(folder) || !lstatSync(folder).isDirectory()) return null;
    const root = realpathSync(folder);
    if (root.length > 1024) return null;
    const relative = path.relative(realpathSync(managed), root);
    if (!relative.startsWith(".." + path.sep) || relative.split(path.sep).every(part => part === "..")) return null;
    for (const [engine, parts, files] of layouts) {
      if (!lstatSync(path.join(root, parts[0] + ".mlmodelc"), { throwIfNoEntry: false })?.isDirectory()) continue;
      if (files.every(name => readable(path.join(root, name))) && parts.every(name => {
        const bundle = path.join(root, name + ".mlmodelc");
        return lstatSync(bundle).isDirectory() && readable(path.join(bundle, "coremldata.bin"));
      })) return { id: "external-" + engine, engine, folder: root };
    }
  } catch {
    return null;
  }
  return null;
}
