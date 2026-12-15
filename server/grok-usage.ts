import { stripProviderCredentialEnv, stripWorkspaceCredentialEnv } from "./credential-env.ts";
import { grokSignedIn } from "./drivers/acp/grok.ts";
import { augmentedPath } from "./env-path.ts";
import { withEngineTelemetryChoice } from "./privacy.ts";
import { execCli } from "./procs.ts";

export async function readGrokUsage(cli: string, baseEnv: NodeJS.ProcessEnv, timeout: number): Promise<unknown> {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: augmentedPath() };
  stripProviderCredentialEnv(env);
  stripWorkspaceCredentialEnv(env);
  if (!grokSignedIn(env)) return null;
  const stdout = await new Promise<string | null>((resolve) => {
    execCli(cli, ["usage", "--json"], { env: withEngineTelemetryChoice(env), timeout, maxBuffer: 1_000_000 },
      (error, out) => resolve(error ? null : out));
  });
  return stdout ? JSON.parse(stdout) as unknown : null;
}
