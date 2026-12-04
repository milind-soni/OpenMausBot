import { useRef, type ComponentProps } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOnScreen } from "@/lib/on-screen";
import { currentTaskBot, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useSidebarRecentMessages } from "./bot-panel/Conversations";
import { lastLine } from "./sidebar-preview";
import { SidebarThreadRow } from "./SidebarThreadRow";

type Props = ComponentProps<typeof SidebarThreadRow> & { bot: Bot; instances: InstanceInfo[]; generation: number };

/** Advanced mode: a thread row with a line of its latest message, read once the row is on screen. Simple mode keeps the
 * plain row and reads nothing. */
export function SidebarConversationRow({ bot, instances, generation, ...props }: Props) {
  return useAdvancedMode()
    ? <PreviewedThreadRow bot={bot} instances={instances} generation={generation} {...props} />
    : <SimpleThreadRow bot={bot} generation={generation} {...props} />;
}

export function useWorkingMessages(bot: Bot, visible: readonly Message[]): readonly Message[] {
  const task = bot.tasks?.find((candidate) => candidate.busy && candidate.threadId !== bot.threadId);
  const generation = useStoreSelector((state) => task ? state.transcriptGeneration[task.threadId] ?? 0 : 0);
  return useSidebarRecentMessages(bot, task ?? { threadId: bot.threadId }, Boolean(task), generation) ?? visible;
}

function SimpleThreadRow({ bot, generation, ...props }: Omit<Props, "instances">) {
  const messages = useSidebarRecentMessages(bot, props.task, Boolean(props.task.busy), generation);
  return <SidebarThreadRow {...props} subagentMessages={messages} />;
}

function PreviewedThreadRow({ bot, instances, generation, ...props }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(ref);
  const messages = useSidebarRecentMessages(bot, props.task, onScreen, generation);
  const preview = messages ? lastLine(currentTaskBot(bot, props.task.threadId), messages, instances, false) : undefined;
  return <div ref={ref}><SidebarThreadRow {...props} preview={preview} subagentMessages={messages} /></div>;
}
