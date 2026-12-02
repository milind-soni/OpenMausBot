import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
  Presentation,
  type LucideIcon,
} from "lucide-react";

const ICON_BY_EXTENSION = new Map<string, LucideIcon>();
const kinds: Array<[LucideIcon, string]> = [
  [FileText, "pdf txt log"],
  [FileType, "doc docx odt rtf pages"],
  [FileSpreadsheet, "xls xlsx xlsm csv tsv ods numbers"],
  [Presentation, "ppt pptx odp key"],
  [FileCode, "md markdown mdx json yaml yml toml xml html htm css js mjs cjs jsx ts tsx py rb go rs java c h cpp sh ps1 sql"],
  [FileImage, "png jpg jpeg gif webp svg bmp heic heif avif tif tiff ico"],
  [FileAudio, "mp3 wav m4a aac ogg oga flac opus"],
  [FileVideo, "mp4 mov webm mkv avi m4v"],
  [FileArchive, "zip tar gz tgz bz2 xz 7z rar"],
];
for (const [icon, extensions] of kinds) {
  for (const extension of extensions.split(" ")) ICON_BY_EXTENSION.set(extension, icon);
}

/** The icon for a file chip, picked from the file name's extension; unknown types get a plain page. */
export function fileTypeIcon(name: string): LucideIcon {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return File;
  return ICON_BY_EXTENSION.get(name.slice(dot + 1).toLowerCase()) ?? File;
}
