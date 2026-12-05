/** Engines a person signs in to with a subscription whose usage limit refuses turns, by the subscription they draw on. */
const SUBSCRIPTION_OF_DRIVER: Readonly<Record<string, string>> = {
  claudeAgent: "claude", codex: "chatgpt", chatgptChat: "chatgpt", grokBuild: "grok", antigravityAgent: "antigravity",
};

type Engine = { instanceId: string; driverKind: string };

/** `other` is another sign-in to `main`'s subscription engine. At `main`'s usage limit it never takes over (rotating
 * accounts to get past a provider's usage limit breaks its terms), unless it bills each use instead of drawing on a
 * plan; it still takes over while `main` is signed out. */
export function otherSignInOfSameSubscription(main: Engine, other: Engine): boolean {
  const subscription = Object.hasOwn(SUBSCRIPTION_OF_DRIVER, main.driverKind) ? SUBSCRIPTION_OF_DRIVER[main.driverKind] : undefined;
  return other.instanceId !== main.instanceId && subscription !== undefined && SUBSCRIPTION_OF_DRIVER[other.driverKind] === subscription;
}
