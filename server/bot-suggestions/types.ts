export type { SuggestionLevel } from "../../shared/suggestion-level.ts";
export type SuggestionKind = "loose-end" | "next-step" | "repeat" | "conflict" | "idea";
export interface Quote { chat: number; text: string } // chat: index into Material.chats
export interface ChatLine { id?: string; by: "person" | "bot" | "routine"; text: string; at?: number }
export interface SuggestionChat { botId: string; threadId: string; lines: ChatLine[]; lastMessageId?: string }
export interface Material { instanceId: string; chats: SuggestionChat[] }
