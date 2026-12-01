import { describe, expect, it, vi } from "vitest";

vi.mock("./bot-box/box.ts", () => ({
  botBox: { enabled: vi.fn(() => false) },
}));

vi.mock("./local-vm-provider.ts", () => ({
  containerComputerMcp: vi.fn((_runtime, _control, _target) => ({
    command: "node",
    args: ["mcp-remote"],
    env: { OMB_REMOTE_MCP_SERVER: "{}" },
  })),
}));

import { botBox } from "./bot-box/box.ts";
import {
  containerComputerMcp,
  LOCAL_VM_IN_BOX_MESSAGE,
  localVmInBoxMessage,
} from "./local-vm-box.ts";

describe("Local VM inside the bot box", () => {
  it("names the Docker socket limit when the box is on", () => {
    expect(localVmInBoxMessage(true)).toBe(LOCAL_VM_IN_BOX_MESSAGE);
    expect(LOCAL_VM_IN_BOX_MESSAGE).toContain("Docker socket");
    expect(LOCAL_VM_IN_BOX_MESSAGE).toContain("bot box");
  });

  it("allows the mount message when the box is off", () => {
    expect(localVmInBoxMessage(false)).toBeUndefined();
  });

  it("refuses containerComputerMcp while the bot box is enabled", async () => {
    vi.mocked(botBox.enabled).mockReturnValue(true);
    await expect(containerComputerMcp("docker")).rejects.toThrow(LOCAL_VM_IN_BOX_MESSAGE);
  });

  it("mounts normally while the bot box is off", async () => {
    vi.mocked(botBox.enabled).mockReturnValue(false);
    const connection = await containerComputerMcp("podman");
    expect(connection.command).toBe("node");
    expect(connection.args).toEqual(["mcp-remote"]);
  });

  it("allows kubernetes runtime even when bot box is enabled (no Docker socket needed)", async () => {
    vi.mocked(botBox.enabled).mockReturnValue(true);
    const connection = await containerComputerMcp("kubernetes");
    expect(connection.command).toBe("node");
    expect(connection.args).toContain("mcp-remote");
  });
});