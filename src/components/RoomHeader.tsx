import { groupDisplayName } from "@/lib/group-name";
import type { ReactNode, RefObject } from "react";
import { ChevronRight, Pause, Plus, Search } from "lucide-react";

import { cn } from "@/lib/cn";
import { roomContextWarnings } from "@/lib/context-warning";
import { effectiveDefaultResponder, jevRoomRoutingOn } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { normalizeState } from "@/lib/mascot";
import { effectivePlace, placeLabelKey } from "@/lib/place";
import { openRoomPanel } from "@/lib/room-panel";
import { chosenResponder, responderChoice, responderTitle } from "@/lib/room-responder";
import { busyPlaceOf, roomSpeakerIds } from "@/lib/room-threads";
import { formatTokens } from "@/lib/usage";
import type { Bot, Group } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { RoomQueueEntry } from "../../shared/wire";
import { BotAvatar } from "./Avatar";
import { RoomContextBadge } from "./ContextWarning";
import { ConversationTurnLimit } from "./ConversationTurnLimit";
import { useCaptionChrome } from "./DesktopCapabilities";
import { ExportTranscriptMenu } from "./ExportTranscriptMenu";
import { RoomHeaderCallButton } from "./GroupCallView";
import { GroupUsageChip } from "./GroupUsageChip";
import { PinnedMessagesMenu, pinnedPreview } from "./PinnedMessagesMenu";
import { PlaceIcon } from "./PlaceIcon";
import { roomMemberQueueTitle } from "./RoomQueueList";
import { RoomWorkingFolderChip } from "./RoomWorkingFolder";
import { Select } from "./Select";
import { GroupTaskPicker } from "./TaskPicker";
import { ThreadPresenceFaces } from "./TeamPresence";
import { RoomAudienceMark } from "./TeamPrivateChatsLine";

export function DefaultResponderSelect({ group, members }: { group: Group; members: Bot[] }) {
  const jevOn = useStoreSelector((state) => jevRoomRoutingOn(state.config));
  const dispatch = useStoreDispatch();
  const responder = effectiveDefaultResponder(group, members);

  const change = (nextValue: string) => {
    dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: chosenResponder(nextValue, responder) } });
  };

  return (
    <Select
      variant="pill"
      size="sm"
      className="shrink-0 max-w-[190px]"
      title={responderTitle(group, members, jevOn)}
      aria-label={t("room.responder.aria")}
      value={responderChoice(responder)}
      onChange={(event) => change(event.target.value)}
    >
      <optgroup label={t("room.responder.groupLead")}>
        {members.map((member) => (
          <option key={member.id} value={`member:${member.id}`}>
            {t("room.responder.leadOption", { name: member.name })}
          </option>
        ))}
      </optgroup>
      <optgroup label={t("room.responder.groupBehavior")}>
        <option value="auto">{jevOn ? t("room.responder.autoOption") : t("room.responder.autoOptionOff")}</option>
        <option value="everyone">{t("room.responder.everyoneOption")}</option>
        <option value="mentions">{t("room.responder.mentionsOption")}</option>
      </optgroup>
    </Select>
  );
}

function memberFaceTitle(
  group: Group,
  members: Bot[],
  bot: Bot,
  placeOf: (entry: RoomQueueEntry) => string | undefined,
  contextWarnings: ReturnType<typeof roomContextWarnings>,
  speakersElsewhere: Set<string>,
): string {
  const busy = group.busyBotId === bot.id;
  const queueTitle = busy ? undefined : roomMemberQueueTitle(group, members, bot, placeOf);
  const contextWarning = contextWarnings.find((warning) => warning.bot.id === bot.id);
  const busyElsewhere = !busy && speakersElsewhere.has(bot.id);
  const held = !group.dm && Boolean(group.holds?.[bot.id]);
  if (held) return t("room.holds.avatarHeld", { name: bot.name });
  if (queueTitle) return queueTitle;
  if (busyElsewhere) return t("room.memberWorkingElsewhere", { name: bot.name });
  return `${bot.name}${busy ? ` — ${t("room.member.working")}` : ""}${contextWarning ? ` — ${t("contextWarning.short", { tokens: formatTokens(contextWarning.tokens) })}` : ""}`;
}

function memberMauses(group: Group, members: Bot[], placeOf: (entry: RoomQueueEntry) => string | undefined) {
  const contextWarnings = roomContextWarnings(group, members);
  const speakersElsewhere = new Set(roomSpeakerIds(group).filter((id) => id !== group.busyBotId));
  return members.map((b) => {
    const busy = group.busyBotId === b.id;
    const queueTitle = busy ? undefined : roomMemberQueueTitle(group, members, b, placeOf);
    const contextWarning = contextWarnings.find((warning) => warning.bot.id === b.id);
    const busyElsewhere = !busy && speakersElsewhere.has(b.id);
    const held = !group.dm && Boolean(group.holds?.[b.id]);
    const task = b.tasks?.find((candidate) => candidate.threadId === group.threadId);
    const effective = busy ? effectivePlace(b, task) : "off";
    const showPlace = busy && effective !== "off" && effective !== "auto";
    return (
      <span
        key={b.id}
        data-held={held || undefined}
        title={memberFaceTitle(group, members, b, placeOf, contextWarnings, speakersElsewhere)}
        className={cn(
          "relative inline-flex rounded-full",
          busy && "ring-2 ring-accent/50 ring-offset-1 ring-offset-app",
          busyElsewhere && "ring-1 ring-hairline ring-offset-1 ring-offset-app",
          queueTitle && !busyElsewhere && "ring-1 ring-accent/30 ring-offset-1 ring-offset-app",
        )}
      >
        <span className={cn("inline-flex", held && "opacity-50 grayscale")}>
          <BotAvatar bot={b} state={normalizeState(b.mascotExpression) ?? "happy"} size={24} animated={false} />
        </span>
        {held && !busy && (
          <span
            className="absolute -right-1 -top-1 flex size-3.5 items-center justify-center rounded-full border border-app bg-raised text-ink-secondary"
            role="img"
            aria-label={t("room.holds.avatarHeld", { name: b.name })}
          >
            <Pause size={8} strokeWidth={3} aria-hidden="true" />
          </span>
        )}
        {contextWarning && <RoomContextBadge tokens={formatTokens(contextWarning.tokens)} />}
        {busy && (
          showPlace ? (
            <span
              className="absolute -right-1 -top-1 flex size-3.5 items-center justify-center rounded-full border border-app bg-accent text-white"
              role="img"
              aria-label={t("place.chipAria", { place: t(placeLabelKey(effective)) })}
            >
              <PlaceIcon place={effective} size={9} strokeWidth={2.5} aria-hidden="true" />
            </span>
          ) : (
            <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full border border-app bg-accent" />
          )
        )}
      </span>
    );
  });
}

const HEADER_FACES = 3;

function FaceStrip({ faces, more, moreTitle, overlap = false }: { faces: ReactNode[]; more: number; moreTitle?: string; overlap?: boolean }) {
  return (
    <span data-room-face-strip="" className={cn("flex max-w-full min-w-0 items-center", overlap ? "-space-x-1.5" : "gap-1.5")}>
      {faces}
      {more > 0 && (
        <span
          title={moreTitle}
          className="relative flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full border border-app bg-raised px-1 text-[11px] font-medium tabular-nums text-ink-secondary"
        >
          +{more}
        </span>
      )}
    </span>
  );
}

export function RoomHeader({
  group,
  members,
  simple,
  remoteClient,
  findOpen,
  onToggleFind,
  onToggleFolder,
  onOpenMembers,
  membersTriggerRef,
  feed = false,
}: {
  group: Group;
  members: Bot[];
  simple: boolean;
  remoteClient: boolean;
  findOpen: boolean;
  onToggleFind: () => void;
  onToggleFolder: () => void;
  onOpenMembers: () => void;
  membersTriggerRef: RefObject<HTMLButtonElement | null>;
  /** Above the room's feed of threads: what belongs to one thread (who has it open, its pin, find, its export and the
   * thread picker) is in that thread's own view beside it. */
  feed?: boolean;
}) {
  const { dragProps: headerDragProps, noDragStyle: headerNoDragStyle } = useCaptionChrome();
  const { groups, bots } = useStoreSelector((state) => ({ groups: state.groups, bots: state.bots }), sameFields);
  const dispatch = useStoreDispatch();
  const placeOf = busyPlaceOf(groups, bots);
  const faces = memberMauses(group, members, placeOf);
  const shownFaces = faces.slice(0, HEADER_FACES);
  const moreFaces = Math.max(0, members.length - HEADER_FACES);
  const overflow = members.slice(HEADER_FACES);
  const overflowWarnings = moreFaces > 0 ? roomContextWarnings(group, members) : [];
  const overflowElsewhere = moreFaces > 0 ? new Set(roomSpeakerIds(group).filter((id) => id !== group.busyBotId)) : new Set<string>();
  const moreTitle = moreFaces > 0
    ? overflow.map((bot) => memberFaceTitle(group, members, bot, placeOf, overflowWarnings, overflowElsewhere)).join("\n")
    : undefined;
  const pinned = (
    <PinnedMessagesMenu
      pins={pinnedPreview(group.messages, group.pinnedMessageId, t("room.aBot"), false)}
      triggerClassName="transition-colors hover:bg-ink/[0.06]"
      onJump={(messageId) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })}
      onUnpin={remoteClient ? undefined : () => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: "" } })}
    />
  );
  const membersLabel = members.length === 1
    ? t("room.members.ariaOne")
    : t("room.members.ariaMany", { count: members.length });
  if (simple) {
    return (
      <div {...headerDragProps} className="@container/roomhead px-5 py-3 pl-14 md:pl-5">
        <div data-roomhead-row className="flex items-center justify-between gap-3">
          <div data-roomhead-identity className="flex min-w-0 flex-col items-start" style={headerNoDragStyle}>
            <button
              type="button"
              data-room-name
              onClick={(event) => openRoomPanel(group.id, event.currentTarget)}
              title={t("room.panel.open")}
              aria-label={t("room.panel.openAria", { name: groupDisplayName(group) })}
              aria-haspopup="dialog"
              style={headerNoDragStyle}
              className="group -mx-2 flex min-w-0 max-w-[calc(100%+1rem)] items-center gap-1 rounded-lg px-2 py-0.5 hover:bg-raised/60 focus-visible:bg-raised/60"
            >
              <span className="truncate text-[15px] font-semibold text-ink">{groupDisplayName(group)}</span><RoomAudienceMark />
              <ChevronRight size={14} aria-hidden="true" className="-ml-1 w-0 shrink-0 text-ink-secondary opacity-0 transition-[width,margin,opacity] duration-150 group-hover:ml-0 group-hover:w-3.5 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:w-3.5 group-focus-visible:opacity-100" />
            </button>
            {group.description && <p className="max-w-full truncate text-[12px] leading-4 text-ink-secondary">{group.description}</p>}
          </div>
          <div data-roomhead-controls className="flex shrink-0 items-center gap-1.5">
            {!feed && <ThreadPresenceFaces threadId={group.threadId} />}
            {!feed && pinned}
            <button
              ref={membersTriggerRef}
              type="button"
              data-room-faces
              onClick={onOpenMembers}
              title={t("room.members.manage")}
              aria-label={membersLabel}
              style={headerNoDragStyle}
              className="flex max-w-full min-w-0 items-center rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
            >
              <FaceStrip faces={shownFaces} more={moreFaces} moreTitle={moreTitle} overlap />
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
      <div
        {...headerDragProps}
        className={cn(
          // A container query never matches the container itself, so the row that wraps is the child below.
          "@container/roomhead px-5 py-3",
          "pl-14 md:pl-5",
        )}
      >
        <div data-roomhead-row className="flex items-center justify-between @max-3xl/roomhead:flex-wrap @max-3xl/roomhead:gap-y-1">
        <div data-roomhead-identity className="flex min-w-0 items-center gap-2 @max-3xl/roomhead:basis-full" style={headerNoDragStyle}>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-[15px] font-semibold text-ink">{groupDisplayName(group)}</span><RoomAudienceMark />
              {!group.dm && !feed && <GroupTaskPicker group={group} />}
            </div>
            {group.description && <p className="truncate text-[12px] leading-4 text-ink-secondary">{group.description}</p>}
          </div>
        </div>
        <div
          data-roomhead-controls
          className="flex min-w-0 items-center gap-1.5 @max-3xl/roomhead:ml-auto @max-3xl/roomhead:flex-wrap @max-3xl/roomhead:justify-end"
        >
          {!feed && <ThreadPresenceFaces threadId={group.threadId} />}
          {!feed && pinned}
          {!feed && <button
            type="button"
            onClick={onToggleFind}
            aria-label={t("chat.find")}
            aria-pressed={findOpen}
            className={cn(
              "flex size-9 items-center justify-center rounded-full transition-colors hover:bg-ink/[0.06]",
              findOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
            )}
            title={t("chat.findShortcut")}
          >
            <Search size={16} />
          </button>}
          {!feed && <ExportTranscriptMenu
            title={groupDisplayName(group)}
            messages={group.messages}
            isGroup
          />}
          {!feed && <ConversationTurnLimit group={group} />}
          <RoomHeaderCallButton group={group} members={members} />
          <GroupUsageChip usage={group.usage} />
          {!remoteClient && !group.dm && <RoomWorkingFolderChip group={group} onToggle={onToggleFolder} />}
          {!remoteClient && !group.dm && <DefaultResponderSelect group={group} members={members} />}
          {group.dm || remoteClient ? (
            <FaceStrip faces={shownFaces} more={moreFaces} moreTitle={moreTitle} />
          ) : (
            <button
              ref={membersTriggerRef}
              type="button"
              data-room-faces
              onClick={onOpenMembers}
              title={t("room.members.manage")}
              aria-label={membersLabel}
              className="flex max-w-full min-w-0 shrink items-center gap-1.5 rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
            >
              <FaceStrip faces={shownFaces} more={moreFaces} moreTitle={moreTitle} />
              <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border border-dashed border-hairline/70 text-ink-secondary">
                <Plus size={11} />
              </span>
            </button>
          )}
        </div>
        </div>
      </div>
  );
}
