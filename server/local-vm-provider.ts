import {
  containerComputerAction as dockerComputerAction,
  containerComputerExists as dockerComputerExists,
  containerComputerFrame as dockerComputerFrame,
  containerComputerScreenshot as dockerComputerScreenshot,
  containerComputerStatus as dockerComputerStatus,
  containerExec as dockerExec,
  containerRuntimeStatus as dockerRuntimeStatus,
  containerComputerMcp as dockerComputerMcp,
  type CommandRunner,
  type ComputerRuntime,
  type ContainerComputerStatus,
  type ContainerExecResult,
  type ContainerRuntimeStatus,
  type DesktopResources,
  type LifecycleAction,
  type LocalVmTarget,
  type Runtime,
} from "./container-computer.ts";
import {
  kubernetesComputerAction,
  kubernetesComputerExists,
  kubernetesComputerStatus,
  kubernetesExec,
  kubernetesRuntimeStatus,
  kubernetesScreenshot,
  kubernetesMcp,
  type KubernetesAction,
} from "./kubernetes-computer.ts";

const COMPUTER_PROVIDER_ENV = "OMB_COMPUTER_PROVIDER";

type ComputerProvider = "docker" | "kubernetes";

function resolveProvider(): ComputerProvider {
  const raw = process.env[COMPUTER_PROVIDER_ENV];
  if (!raw || raw === "") return "docker";
  const lower = raw.toLowerCase().trim();
  if (lower === "kubernetes") return "kubernetes";
  throw Object.assign(
    new Error(
      `Unrecognized ${COMPUTER_PROVIDER_ENV}=${raw}. Set to "kubernetes" or unset for Docker/Podman/Apple container runtime.`,
    ),
    { status: 500 },
  );
}

export async function containerRuntimeStatus(
  runner?: CommandRunner,
  platform?: NodeJS.Platform,
): Promise<ContainerRuntimeStatus> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesRuntimeStatus();
  }
  return dockerRuntimeStatus(runner, platform);
}

export async function containerComputerStatus(
  runner?: CommandRunner,
  platform?: NodeJS.Platform,
  target?: LocalVmTarget,
  options?: { probeDesktop?: boolean },
): Promise<ContainerComputerStatus> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesComputerStatus(target ?? { key: "", containerName: "", workspaceDir: "", viewerPort: null, label: "" }, options);
  }
  return dockerComputerStatus(runner, platform, target, options);
}

export async function containerComputerAction(
  action: LifecycleAction,
  runner?: CommandRunner,
  platform?: NodeJS.Platform,
  target?: LocalVmTarget,
  resources?: DesktopResources,
): Promise<ContainerComputerStatus> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    if (action === "pull") {
      throw Object.assign(
        new Error("Kubernetes provider uses prebuilt images; pull is not supported"),
        { status: 409 },
      );
    }
    return kubernetesComputerAction(action as KubernetesAction, target ?? { key: "", containerName: "", workspaceDir: "", viewerPort: null, label: "" });
  }
  return dockerComputerAction(action, runner, platform, target, resources);
}

export async function containerComputerExists(
  runtime: ComputerRuntime,
  target: LocalVmTarget,
  runner?: CommandRunner,
): Promise<boolean> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesComputerExists(target);
  }
  return dockerComputerExists(runtime as Runtime, target, runner);
}

export async function containerComputerFrame(
  runner?: CommandRunner,
  platform?: NodeJS.Platform,
  target?: LocalVmTarget,
): Promise<{ png: string; format: "png" | "jpeg" }> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    const dataUrl = await kubernetesScreenshot(target ?? { key: "", containerName: "", workspaceDir: "", viewerPort: null, label: "" });
    const match = dataUrl.match(/^data:image\/(png|jpeg);base64,(.+)$/);
    if (!match) throw Object.assign(new Error("Invalid screenshot data URL"), { status: 502 });
    return { png: match[2]!, format: match[1] as "png" | "jpeg" };
  }
  return dockerComputerFrame(runner, platform, target);
}

export async function containerComputerScreenshot(
  runner?: CommandRunner,
  platform?: NodeJS.Platform,
  target?: LocalVmTarget,
): Promise<string> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesScreenshot(target ?? { key: "", containerName: "", workspaceDir: "", viewerPort: null, label: "" });
  }
  return dockerComputerScreenshot(runner, platform, target);
}

export async function containerExec(
  target: Pick<LocalVmTarget, "containerName">,
  command: string,
  options?: { timeoutSeconds?: number; runtime?: string; exec?: unknown },
): Promise<ContainerExecResult> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesExec(target as LocalVmTarget, command, { timeoutSeconds: options?.timeoutSeconds });
  }
  return dockerExec(target, command, options as Parameters<typeof dockerExec>[2]);
}

export async function containerComputerMcp(
  runtime: ComputerRuntime,
  control?: { url: string; token: string },
  target?: LocalVmTarget,
  deskJournal = false,
): Promise<{ command: string; args: string[]; env: Record<string, string> }> {
  const provider = resolveProvider();
  if (provider === "kubernetes") {
    return kubernetesMcp(target ?? { key: "", containerName: "", workspaceDir: "", viewerPort: null, label: "" });
  }
  const mounted = dockerComputerMcp(runtime as Runtime, control, target);
  return deskJournal && control ? { ...mounted, env: { ...mounted.env, OMB_COMPUTER_JOURNAL: "desk" } } : mounted;
}

