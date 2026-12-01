import { lazy, Suspense } from "react";
import { useOnCall } from "@/lib/call";
import { track } from "@/lib/analytics";
import type { Bot, Group } from "@/state/store";
import { CallTargetButton, type CallButtonPlacement } from "./CallView";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useDesktopCapabilities } from "./DesktopCapabilities";

const GroupCall = lazy(() => import("./GroupCallBody"));

/** `fill` (Simple composer): a round button in that colour, with its glyph in `ink`. */
export function GroupCallButton({ group, members, placement, fill, ink }: { group: Group; members: Bot[]; placement?: CallButtonPlacement; fill?: string; ink?: string }) {
  const { capabilities, ready } = useDesktopCapabilities();
  if (group.dm) return null;
  if (ready && !capabilities.dictation.available) return null;
  return (
    <CallTargetButton
      placement={placement}
      fill={fill}
      ink={ink}
      targetId={group.id}
      targetName={group.name}
      voices={members.map((member) => member.voice)}
      setupBotId={members.find((member) => !member.voice)?.id ?? members[0]?.id}
      requireExplicitVoices
      onStart={() => track("group_call_started", { memberCount: members.length })}
    />
  );
}

/** The room header's call button: in Simple mode the room calls from its composer instead. */
export function RoomHeaderCallButton({ group, members }: { group: Group; members: Bot[] }) {
  const advanced = useAdvancedMode();
  return advanced ? <GroupCallButton group={group} members={members} /> : null;
}

export function GroupCallOverlay({ group, members }: { group: Group; members: Bot[] }) {
  const active = useOnCall() === group.id;
  if (!active) return null;
  return (
    <Suspense fallback={null}>
      <GroupCall group={group} members={members} />
    </Suspense>
  );
}
