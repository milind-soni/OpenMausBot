import { useEffect, useRef, useState } from "react";
import { MessageCircle } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import type { Bot } from "@/state/store";
import { inputCls } from "./field";
import { Switch } from "../SettingsPrimitives";

export type ChatChannelPlatform = "discord";
export type ChatChannelState = "connecting" | "connected" | "reconnecting" | "stopped" | "error";

export interface ChatChannelView {
  platform: ChatChannelPlatform;
  connected: boolean;
  identity?: { platform: ChatChannelPlatform; id: string; username?: string; displayName?: string };
  allowlist: { chats: string[]; users?: string[]; guilds?: string[] };
  requireMention: boolean;
  connectedAt?: number;
  conversations: number;
  lastError?: { at: number; message: string };
  connection: ChatChannelState;
}

const EMPTY: Record<ChatChannelPlatform, ChatChannelView> = {
  discord: { platform: "discord", connected: false, allowlist: { chats: [] }, requireMention: true, conversations: 0, connection: "stopped" },
};

function ids(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，]+/u).map((value) => value.trim()).filter(Boolean))];
}

function failureText(cause: unknown): string {
  if (cause instanceof ApiError && cause.status === 403) return t("channels.adminOnly");
  return cause instanceof Error && cause.message ? cause.message : t("channels.failed");
}

function stateLabel(state: ChatChannelState): string {
  switch (state) {
    case "connected": return t("channels.state.connected");
    case "connecting": return t("channels.state.connecting");
    case "reconnecting": return t("channels.state.reconnecting");
    case "error": return t("channels.state.error");
    default: return t("channels.state.stopped");
  }
}

function ChannelCard({ botId, channel, onChanged, writes }: {
  botId: string;
  channel: ChatChannelView;
  onChanged: (channel: ChatChannelView) => void;
  /** Bumped by every mutation, so a status read that started earlier cannot overwrite what this card saved. */
  writes: { current: number };
}) {
  const [token, setToken] = useState("");
  const [chats, setChats] = useState(channel.allowlist.chats.join(", "));
  const [users, setUsers] = useState((channel.allowlist.users ?? []).join(", "));
  const [guilds, setGuilds] = useState((channel.allowlist.guilds ?? []).join(", "));
  const [requireMention, setRequireMention] = useState(channel.requireMention);
  const [busy, setBusy] = useState<"connect" | "save" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const policyKey = JSON.stringify([channel.connected, channel.allowlist, channel.requireMention]);

  useEffect(() => {
    setChats(channel.allowlist.chats.join(", "));
    setUsers((channel.allowlist.users ?? []).join(", "));
    setGuilds((channel.allowlist.guilds ?? []).join(", "));
    setRequireMention(channel.requireMention);
  }, [policyKey]);

  const path = `/api/bots/${botId}/channels/discord`;
  const run = async (kind: NonNullable<typeof busy>, request: () => Promise<{ channel: ChatChannelView }>, done: string) => {
    const mine = ++writes.current;
    setBusy(kind);
    setError(null);
    setNote(null);
    try {
      const answer = await request();
      if (writes.current !== mine) return false;
      onChanged(answer.channel);
      setNote(done);
      return true;
    } catch (cause) {
      if (writes.current === mine) setError(failureText(cause));
      return false;
    } finally {
      if (writes.current === mine) {
        writes.current += 1;
        setBusy(null);
      }
    }
  };
  const connect = async () => {
    const ok = await run("connect", () => api<{ channel: ChatChannelView }>(path, {
      method: "PUT",
      body: JSON.stringify({ token: token.trim() }),
    }), t("channels.connectedNote"));
    if (ok) setToken("");
  };
  const save = () => void run("save", () => api<{ channel: ChatChannelView }>(path, {
    method: "PATCH",
    body: JSON.stringify({
      allowlist: {
        chats: ids(chats),
        users: ids(users),
        guilds: ids(guilds),
      },
      requireMention,
    }),
  }), t("channels.savedNote"));
  const disconnect = async () => {
    const ok = await run("disconnect", () => api<{ channel: ChatChannelView }>(path, { method: "DELETE" }), t("channels.disconnectedNote"));
    if (ok) {
      setConfirmDisconnect(false);
      setToken("");
    }
  };
  const dot = channel.connection === "connected" ? "bg-success"
    : channel.connection === "connecting" || channel.connection === "reconnecting" ? "bg-warning"
      : channel.connection === "error" ? "bg-danger" : "bg-ink/30";
  const tokenField = (
    <>
      <label className="block">
        <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("channels.token")}</span>
        <input
          type="password"
          autoComplete="off"
          value={token}
          disabled={busy !== null}
          onChange={(event) => setToken(event.target.value)}
          placeholder={t("channels.tokenPlaceholder.discord")}
          className={`${inputCls} disabled:opacity-50`}
        />
      </label>
      <p className="text-[12px] leading-5 text-ink-secondary">{t("channels.tokenOnce")}</p>
      <div className="flex justify-end">
        <button
          type="button"
          disabled={busy !== null || !token.trim()}
          onClick={() => void connect()}
          className="rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy === "connect" ? t("channels.connecting") : channel.connected ? t("channels.reconnect") : t("channels.connect")}
        </button>
      </div>
    </>
  );

  return (
    <div className="rounded-xl border border-hairline/50 bg-card p-4" data-channel="discord">
      <div className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-inset text-ink-secondary"><MessageCircle size={16} aria-hidden="true" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[14px] font-medium text-ink">{t("channels.platform.discord")}</span>
            <span role="status" className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary" data-channel-state={channel.connection}>
              <span aria-hidden="true" className={cn("size-1.5 rounded-full", dot)} />
              {stateLabel(channel.connection)}
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-5 text-ink-secondary">
            {t("channels.discord.help")}
          </p>
          {channel.connected && channel.identity && (
            <div className="mt-1 text-[12px] text-ink-secondary">
              {[channel.identity.displayName, channel.identity.username ? `@${channel.identity.username}` : null].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>
      </div>

      {channel.lastError && (
        <div role="status" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {t("channels.lastError", { message: channel.lastError.message })}
        </div>
      )}

      <div className="mt-3 flex flex-col gap-3">
        {channel.connected ? (
          <details className="text-[12px]">
            <summary className="cursor-pointer select-none font-medium text-ink-secondary hover:text-ink">{t("channels.replaceToken")}</summary>
            <div className="mt-2 flex flex-col gap-2">{tokenField}</div>
          </details>
        ) : tokenField}

        {channel.connected && (
          <div className="border-t border-hairline/40 pt-3">
            <div className="text-[13px] font-medium text-ink">{t("channels.allowlist.title")}</div>
            <p className="mt-0.5 text-[12px] leading-5 text-ink-secondary">{t("channels.allowlist.help")}</p>
            <div className="mt-2 grid gap-2.5">
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("channels.allowlist.chats")}</span>
                <input value={chats} disabled={busy !== null} onChange={(event) => setChats(event.target.value)} placeholder={t("channels.allowlist.chatsPlaceholder")} className={`${inputCls} disabled:opacity-50`} />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("channels.allowlist.users")}</span>
                <input value={users} disabled={busy !== null} onChange={(event) => setUsers(event.target.value)} placeholder={t("channels.allowlist.usersPlaceholder")} className={`${inputCls} disabled:opacity-50`} />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("channels.allowlist.guilds")}</span>
                <input value={guilds} disabled={busy !== null} onChange={(event) => setGuilds(event.target.value)} placeholder={t("channels.allowlist.guildsPlaceholder")} className={`${inputCls} disabled:opacity-50`} />
              </label>
              <div className="flex items-start justify-between gap-3 rounded-lg bg-inset px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[13px] text-ink">{t("channels.requireMention")}</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-ink-secondary">{t("channels.requireMentionHint")}</div>
                </div>
                <Switch aria-label={t("channels.requireMention")} checked={requireMention} disabled={busy !== null} onClick={() => setRequireMention((current) => !current)} />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              {confirmDisconnect ? (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary">
                  <span>{t("channels.confirmDisconnect")}</span>
                  <button type="button" disabled={busy !== null} onClick={() => void disconnect()} className="rounded-lg bg-danger/15 px-2.5 py-1.5 text-[12px] font-medium text-danger hover:bg-danger/25 disabled:opacity-40">
                    {t("channels.disconnect")}
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => setConfirmDisconnect(false)} className="rounded-lg px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-raised">
                    {t("common.cancel")}
                  </button>
                </div>
              ) : (
                <button type="button" disabled={busy !== null} onClick={() => setConfirmDisconnect(true)} className="rounded-lg px-2 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40">
                  {t("channels.disconnect")}
                </button>
              )}
              <button type="button" disabled={busy !== null} onClick={save} className="rounded-lg bg-control px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-40">
                {busy === "save" ? t("channels.saving") : t("channels.save")}
              </button>
            </div>
            <div className="mt-2 text-[12px] text-ink-tertiary">{t("channels.conversations", { count: channel.conversations })}</div>
          </div>
        )}
      </div>

      {note && <div role="status" className="mt-2 text-[12px] text-success">{note}</div>}
      {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
    </div>
  );
}

/** Discord bridge for one bot. Tokens are write-only: the server returns only status and policy. */
export function ChatChannelsSection({ bot }: { bot: Pick<Bot, "id"> }) {
  const [channels, setChannels] = useState<Record<ChatChannelPlatform, ChatChannelView> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const writes = useRef(0);

  const apply = (answer: { channels: ChatChannelView[] }) => {
    const next = { ...EMPTY };
    for (const channel of answer.channels) next[channel.platform] = channel;
    setChannels(next);
  };

  const load = () => {
    setError(null);
    const started = writes.current;
    api<{ channels: ChatChannelView[] }>(`/api/bots/${bot.id}/channels`).then((answer) => {
      if (writes.current === started) apply(answer);
    }).catch((cause: unknown) => { if (writes.current === started) setError(failureText(cause)); });
  };

  useEffect(() => {
    let active = true;
    setChannels(null);
    setError(null);
    const started = writes.current;
    api<{ channels: ChatChannelView[] }>(`/api/bots/${bot.id}/channels`).then((answer) => {
      if (active && writes.current === started) apply(answer);
    }).catch((cause: unknown) => { if (active && writes.current === started) setError(failureText(cause)); });
    return () => { active = false; };
  }, [bot.id]);

  const loaded = channels !== null;
  // The Gateway reports readiness after the connect call returns, so the status is re-read while the section is open.
  useEffect(() => {
    if (!loaded) return;
    let active = true;
    const timer = setInterval(() => {
      const started = writes.current;
      api<{ channels: ChatChannelView[] }>(`/api/bots/${bot.id}/channels`).then((answer) => {
        if (active && writes.current === started) apply(answer);
      }).catch(() => {});
    }, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [bot.id, loaded]);

  if (error) {
    return (
      <div className="flex flex-col gap-2 rounded-xl bg-card p-4" data-chat-channels>
        <div role="alert" className="text-[13px] text-danger">{error}</div>
        <div><button type="button" onClick={load} className="rounded-lg bg-control px-3 py-1.5 text-[13px] text-ink hover:bg-raised-hover">{t("channels.retry")}</button></div>
      </div>
    );
  }
  if (!channels) {
    return <div className="rounded-xl bg-card p-4 text-[13px] text-ink-secondary" data-chat-channels>{t("channels.loading")}</div>;
  }

  const changed = (next: ChatChannelView) => setChannels((current) => ({ ...(current ?? EMPTY), [next.platform]: next }));
  return (
    <div className="flex flex-col gap-3" data-chat-channels>
      <p className="text-[13px] leading-5 text-ink-secondary">{t("channels.note")}</p>
      <ChannelCard botId={bot.id} channel={channels.discord} onChanged={changed} writes={writes} />
    </div>
  );
}
