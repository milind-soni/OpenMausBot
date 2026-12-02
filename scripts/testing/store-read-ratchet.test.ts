// Each source file's calls to useStore(), the whole-store read: a component that calls it draws again on every store
// change, another bot's message included, whatever it shows. Read what a component draws with useStoreSelector
// (src/state/store-select.ts) instead. A count may only go down: a PR that adds a call fails here. One that removes calls
// passes and is told which numbers to lower; scripts/tighten-ratchets.mjs lowers any left at each release.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { storeReadsIn } from "../tighten-ratchets.mjs";

const ROOT = new URL("../../", import.meta.url);

const READS: Record<string, number> = {
  "src/App.tsx": 1,
  "src/components/AppNotices.tsx": 1,
  "src/components/ArchivedBotsPanel.tsx": 1,
  "src/components/AwakeBotsPicker.tsx": 2,
  "src/components/BrowserPanel.tsx": 2,
  "src/components/BrowserProfilesManager.tsx": 1,
  "src/components/ClaudeCodeSwitches.tsx": 2,
  "src/components/CloudAddDialog.tsx": 1,
  "src/components/CloudEngineSignIn.tsx": 2,
  "src/components/CloudIntent.tsx": 1,
  "src/components/CloudSetup.tsx": 2,
  "src/components/CommandAllowlistDialog.tsx": 1,
  "src/components/CompanyModels.tsx": 1,
  "src/components/ComputerPanel.tsx": 1,
  "src/components/ComputerSharingSettings.tsx": 1,
  "src/components/ConnectedWorkspacesSettings.tsx": 1,
  "src/components/ConversationTurnLimit.tsx": 1,
  "src/components/EngineAccounts.tsx": 3,
  "src/components/EngineSetup.tsx": 5,
  "src/components/FilePreviewPanel.tsx": 1,
  "src/components/FilesView.tsx": 2,
  "src/components/ForkPanel.tsx": 1,
  "src/components/HelperIntro.tsx": 1,
  "src/components/HelperSetup.tsx": 3,
  "src/components/ImportSettings.tsx": 1,
  "src/components/LiveCallSettings.tsx": 1,
  "src/components/LiveKeyNeeded.tsx": 1,
  "src/components/LiveKeySetup.tsx": 1,
  "src/components/LiveProviderSettings.tsx": 1,
  "src/components/LocalComputerSection.tsx": 1,
  "src/components/LocalVmWorkspace.tsx": 1,
  "src/components/ManageMembersPanel.tsx": 1,
  "src/components/MausBotWelcome.tsx": 3,
  "src/components/McpServersPanel.tsx": 1,
  "src/components/MemberApps.tsx": 1,
  "src/components/NewBotDialog.tsx": 2,
  "src/components/NoEngines.tsx": 1,
  "src/components/NotificationsPanel.tsx": 3,
  "src/components/OllamaServer.tsx": 1,
  "src/components/ReadyBotGallery.tsx": 1,
  "src/components/RoutineCalendarPage.tsx": 3,
  "src/components/RoutineScheduleNote.tsx": 1,
  "src/components/SetupOffer.tsx": 1,
  "src/components/SimpleHelperIntro.tsx": 1,
  "src/components/TailnetComputers.tsx": 2,
  "src/components/TeamCanvas.tsx": 2,
  "src/components/TeamDialog.tsx": 1,
  "src/components/TeamMapPage.tsx": 2,
  "src/components/TeamOwner.tsx": 3,
  "src/components/TeamSettingsDialog.tsx": 1,
  "src/components/UsageCaps.tsx": 1,
  "src/components/UsageSection.tsx": 4,
  "src/components/VoiceEveryReplySetting.tsx": 1,
  "src/components/VoiceHearingSetting.tsx": 1,
  "src/components/VoiceSettings.tsx": 1,
  "src/components/VoiceSetupDialog.tsx": 1,
  "src/components/WebPanelPage.tsx": 2,
  "src/components/WebhookTrigger.tsx": 1,
  "src/components/WorkspacesSection.tsx": 1,
  "src/components/announcements/AnnouncementsPage.tsx": 2,
  "src/components/announcements/use-announcements.ts": 1,
  "src/components/browser/PasskeyNotice.tsx": 1,
  "src/components/cloud-welcome/CloudWelcome.tsx": 1,
  "src/components/cloud-welcome/WelcomeKeeper.tsx": 1,
  "src/components/cloud-welcome/WelcomeSteps.tsx": 1,
  "src/components/cloud-welcome/parts.tsx": 1,
  "src/components/conversation-share/ConversationShareDialogs.tsx": 1,
  "src/components/data/DataPanel.tsx": 1,
  "src/components/data/InlineDataChart.tsx": 1,
  "src/components/keys/KeyPanels.tsx": 3,
  "src/components/keys/KeyRow.tsx": 2,
  "src/components/onboarding/ChiefIntro.tsx": 1,
  "src/components/onboarding/ConnectAi.tsx": 1,
  "src/components/onboarding/FirstConversationTour.tsx": 1,
  "src/components/onboarding/GuidedTour.tsx": 1,
  "src/components/onboarding/MeetScreen.tsx": 1,
  "src/components/onboarding/WelcomeFlow.tsx": 1,
  "src/components/onboarding/WelcomeGate.tsx": 1,
  "src/components/published-apps/AppPreviewPanel.tsx": 1,
  "src/components/published-apps/PublishedAppsPage.tsx": 1,
  "src/components/remote-desktop-panel.tsx": 1,
  "src/components/team-files/TeamFilesPage.tsx": 1,
  "src/components/usage/TraceWaterfall.tsx": 2,
  "src/components/usage/UsageInsights.tsx": 1,
  "src/state/store-ref.ts": 1,
  "src/state/store-select.ts": 1,
};

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "src"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\n").filter((file) => /\.(ts|tsx)$/.test(file) && !file.includes(".test.") && !file.includes("/testing/"));
}

describe("whole-store reads", () => {
  it("no file calls useStore() more often than written here", () => {
    const grown: string[] = [], shrunk: string[] = [];
    for (const file of sourceFiles()) {
      const calls = storeReadsIn(readFileSync(new URL(file, ROOT), "utf8"));
      const written = READS[file] ?? 0;
      if (calls > written) grown.push(`${file} calls useStore() ${calls} times, ${written ? `more than ${written}` : "and is not listed"}: select what it draws with useStoreSelector`);
      else if (calls < written) shrunk.push(`${file}: ${written} → ${calls}`);
    }
    if (shrunk.length) console.info(`Fewer useStore() calls than written in scripts/testing/store-read-ratchet.test.ts; lower these numbers (or run node scripts/tighten-ratchets.mjs):\n${shrunk.join("\n")}`);
    expect(grown, "See src/state/store-select.ts").toEqual([]);
  });
});
