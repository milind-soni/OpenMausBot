import { useRef, type ComponentProps } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOnScreen } from "@/lib/on-screen";
import { currentTaskBot, visibleMessages, type Bot, type InstanceInfo } from "@/state/store";
import { useSidebarRecentMessages } from "./bot-panel/Conversations";
import { lastLine } from "./sidebar-preview";
import { SidebarThreadRow } from "./SidebarThreadRow";

type Props = ComponentProps<typeof SidebarThreadRow> & { bot: Bot; instances: InstanceInfo[]; generation: number };

/** Advanced mode: a thread row with a line of its latest message, read once the row is on screen. Simple mode keeps the
 * plain row and reads nothing. */
export function SidebarConversationRow({ bot, instances, generation, ...props }: Props) {
  return useAdvancedMode()
    ? <PreviewedThreadRow bot={bot} instances={instances} generation={generation} {...props} />
    : <SidebarThreadRow {...props} subagentMessages={props.task.threadId === bot.threadId ? visibleMessages(bot) : undefined} defaultModel={bot.modelSelection} instances={instances} />;
}

function PreviewedThreadRow({ bot, instances, generation, ...props }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(ref);
  const messages = useSidebarRecentMessages(bot, props.task, onScreen, generation);
  const preview = messages ? lastLine(currentTaskBot(bot, props.task.threadId), messages, instances, false) : undefined;
  return <div ref={ref}><SidebarThreadRow {...props} preview={preview} subagentMessages={messages} defaultModel={bot.modelSelection} instances={instances} /></div>;
}
