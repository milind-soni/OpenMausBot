import { botBox } from "./bot-box/box.ts";
import {
  type LocalVmTarget,
  SHARED_LOCAL_VM_TARGET,
  type ComputerRuntime,
} from "./container-computer.ts";
import { containerComputerMcp as facadeContainerComputerMcp } from "./local-vm-provider.ts";

export const LOCAL_VM_IN_BOX_MESSAGE =
  "The Local VM needs the Docker socket, which the bot box does not expose";

export function localVmInBoxMessage(boxEnabled: boolean): string | undefined {
  return boxEnabled ? LOCAL_VM_IN_BOX_MESSAGE : undefined;
}

export async function containerComputerMcp(
  runtime: ComputerRuntime,
  control?: { url: string; token: string },
  target: LocalVmTarget = SHARED_LOCAL_VM_TARGET,
  deskJournal = false,
): Promise<{ command: string; args: string[]; env: Record<string, string> }> {
  if (runtime !== "kubernetes") {
    const boxed = localVmInBoxMessage(botBox.enabled());
    if (boxed) throw Object.assign(new Error(boxed), { status: 409, code: "bot_box" });
  }
  const mounted = await facadeContainerComputerMcp(runtime, control, target);
  return deskJournal && control ? { ...mounted, env: { ...mounted.env, OMB_COMPUTER_JOURNAL: "desk" } } : mounted;
}