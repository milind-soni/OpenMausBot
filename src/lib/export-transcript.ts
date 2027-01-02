import type { Message } from "@/state/store";
import { closeUnfinishedCodeFence } from "../../shared/markdown-code-fence";
import { trimBlankLines } from "../../shared/system-message-guard";
import { splitTranscriptAttachments } from "./composer-attachments";
import { copyText } from "./copy-text";

export interface ExportTranscriptOptions {
  title: string;
  messages: readonly Message[];
  botName?: string;
  isGroup?: boolean;
  exportedAt?: Date;
  includeTools?: boolean;
}

export function formatExportDate(date: Date): string {
  try {
    return date.toLocaleString("en-US", {
      dateStyle: "long",
      timeStyle: "short",
    });
  } catch {
    return date.toISOString();
  }
}

export function formatMessageTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function markdownLabel(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
}

function inlineCode(value: string): string {
  let delimiter = "`";
  for (const match of value.matchAll(/`+/g)) {
    if (match[0].length >= delimiter.length) delimiter = "`".repeat(match[0].length + 1);
  }
  const text = value.replace(/[\r\n]+/g, " ");
  const padding = /^[` ]|[` ]$/.test(text) ? " " : "";
  return `${delimiter}${padding}${text}${padding}${delimiter}`;
}

export function formatTranscriptMarkdown(options: ExportTranscriptOptions): string {
  const {
    title,
    messages,
    botName,
    isGroup = false,
    exportedAt = new Date(),
    includeTools = true,
  } = options;

  const headerTitle = isGroup ? `# Group: ${markdownLabel(title)}` : `# Thread with ${markdownLabel(title)}`;
  const lines: string[] = [
    headerTitle,
    `_Exported on ${formatExportDate(exportedAt)}_`,
    "",
    "---",
  ];

  if (!messages || messages.length === 0) {
    lines.push("", "_No messages in this conversation yet._");
    return lines.join("\n");
  }

  for (const message of messages) {
    const isUser = message.role === "user";
    const author = isUser ? "User" : message.from?.name || botName || "Assistant";
    const time = formatMessageTime(message.at);

    const messageLines: string[] = [];

    const userContent = isUser ? splitTranscriptAttachments(message.text ?? "", false, false) : null;
    const text = userContent?.display ?? message.text;
    if (text?.trim()) {
      messageLines.push(closeUnfinishedCodeFence(text));
    }

    // Export display names, never private storage paths or actionable image URLs.
    for (const attachment of [...(userContent?.images ?? []), ...(userContent?.files ?? [])]) {
      messageLines.push(`📎 _Attachment:_ ${inlineCode(attachment.name)}`);
    }
    if (message.attachments && message.attachments.length > 0) {
      for (const att of message.attachments) {
        messageLines.push(`📎 _Attachment:_ ${inlineCode(att.kind === "file" ? att.name : att.path)}`);
      }
    }

    if (message.card) {
      const cardLines = [`> 📋 **${markdownLabel(message.card.title)}**`];
      if (message.card.subtitle) {
        cardLines.push(`> ${markdownLabel(message.card.subtitle)}`);
      }
      if (message.card.options && message.card.options.length > 0) {
        cardLines.push(
          `> Options: ${message.card.options.map(inlineCode).join(", ")}`,
        );
      }
      if (message.card.answered) {
        cardLines.push(`> Selected: **${markdownLabel(message.card.answered)}**`);
      }
      messageLines.push(cardLines.join("\n"));
    }

    if (includeTools && message.kind === "activity" && message.tool) {
      const toolLabel = message.tool.spoken || message.tool.name;
      const statusIcon = message.tool.ok === false ? "❌" : "🔧";
      messageLines.push(`> ${statusIcon} _Used tool:_ ${inlineCode(toolLabel)}`);
    }

    if (message.kind === "screen" && (message.hasImage || message.png)) {
      messageLines.push("📷 _Screen capture (image not included in Markdown export)._");
    }

    if (messageLines.length > 0) {
      lines.push("");
      lines.push(`### **${markdownLabel(author)}** _(${time})_`);
      lines.push("");
      lines.push(messageLines.join("\n\n"));
      lines.push("");
      lines.push("---");
    }
  }

  return lines.join("\n");
}

function filenameSlug(value: string, fallback: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 120)
      .replace(/^-|-$/g, "") || fallback
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function fileDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function slugifyTranscriptFilename(title: string, date = new Date()): string {
  return `${filenameSlug(title, "conversation")}-transcript-${fileDate(date)}.md`;
}

export interface ExportReplyOptions {
  text: string;
  author: string;
  at: number;
}

export function formatReplyMarkdown({ text, author, at }: ExportReplyOptions): string {
  return [
    `# Reply from ${markdownLabel(author)}`,
    `_Sent on ${formatExportDate(new Date(at))}_`,
    "",
    "---",
    "",
    closeUnfinishedCodeFence(trimBlankLines(text)),
    "",
  ].join("\n");
}

export function replyFilename(author: string, at: number): string {
  const date = new Date(at);
  return `${filenameSlug(author, "bot")}-reply-${fileDate(date)}-${pad2(date.getHours())}${pad2(date.getMinutes())}.md`;
}

export function downloadMarkdownTranscript(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function copyTranscriptToClipboard(content: string | Promise<string>): Promise<boolean> {
  return (await copyText(content)) === "copied";
}
