import type { ReactNode } from "react";

import { AppsPage } from "./BotApps";
import { ApprovalsPage } from "./BotApprovals";
import { AutomationsPage } from "./BotAutomations";
import { ComputerPage } from "./BotComputer";
import { ConnectPage } from "./BotConnect";
import { BotConversations } from "./BotConversations";
import { FilesPage } from "./BotFiles";
import { ModelPage } from "./BotModel";
import { ChecksPage, MorePage } from "./BotMore";
import type { BotPage } from "./BotPages";
import type { BotPageContext } from "./BotPanelHome";
import { SkillsPage } from "./BotSkills";
import { VaultPage } from "./BotVault";
import { VoicePage } from "./BotVoice";
import { InstructionsPage, MemoryPage } from "./BotWords";

type PageProps = BotPageContext & { onOpen: (page: BotPage) => void };

const BODIES: Record<BotPage, (props: PageProps) => ReactNode> = {
  instructions: InstructionsPage, memory: MemoryPage, model: ModelPage, apps: AppsPage, automations: AutomationsPage, computer: ComputerPage, files: FilesPage,
  approvals: ApprovalsPage, conversations: ({ bot }) => <div><BotConversations bot={bot} /></div>, more: MorePage,
  skills: SkillsPage, voice: VoicePage, vault: VaultPage, checks: ChecksPage, connect: ConnectPage,
};

export function BotPanelPage({ page, ...context }: PageProps & { page: BotPage }) {
  const Body = BODIES[page];
  return <div data-bot-page-view={page} className="flex flex-col gap-6"><Body {...context} /></div>;
}
