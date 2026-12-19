import { dirname, join, resolve } from "node:path";
import type { ForgejoClient } from "./forgejo/client.ts";
import { WorkspaceOperationQueue } from "./forgejo/operations.ts";
import { cleanupWorkspace, type CleanupResult } from "./forgejo/preservation.ts";
import { createForgejoWorkspaces, type WorkspaceIdentity } from "./forgejo/workspace.ts";

export interface ProjectForgejoLifecycle {
  bootstrap(identity: WorkspaceIdentity): Promise<unknown>;
  commitAndPush(identity: WorkspaceIdentity, message: string, author?: { name: string; email: string }): Promise<string>;
  cleanup(userId: string): Promise<CleanupResult>;
}

export function createProjectForgejoLifecycle(options: { root: string; client: ForgejoClient }): ProjectForgejoLifecycle {
  const root = resolve(options.root);
  const operations = new WorkspaceOperationQueue();
  const workspaces = createForgejoWorkspaces({ root, client: options.client, operations });
  return {
    bootstrap: identity => workspaces.bootstrap(identity),
    commitAndPush: (identity, message, author) => workspaces.commitAndPush(identity, message, author),
    cleanup(userId): Promise<CleanupResult> {
      const userRoot = join(root, "users", userId);
      return cleanupWorkspace({
        root: userRoot,
        repositoryPath: join(userRoot, "common-git"),
        quarantineDir: join(dirname(userRoot), ".quarantine"),
        operations,
      });
    },
  };
}
