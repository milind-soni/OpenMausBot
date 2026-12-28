import { api, type ConfigStatus } from "@/state/store";

export type OwnProfile = NonNullable<ConfigStatus["profile"]>;

/** Settings → Profile for a person who has one of their own (PUT /api/me, open to every member): everyone on a Team
 * Cloud, and a member of a self-hosted server (`config.ownProfile`). The address is their sign-in's and never changes
 * here. For the owner of a self-hosted server Settings → Profile is the server's one profile, saved through
 * PUT /api/config as before. */
export function saveTeamProfile(patch: Partial<Pick<OwnProfile, "name" | "aboutMe" | "avatarUrl">>): Promise<OwnProfile> {
  return api<OwnProfile>("/api/me", { method: "PUT", body: JSON.stringify(patch), timeoutMs: 10_000 });
}

/** On a Team Cloud, whose words a person's line is when they are not the viewer's: their name over the line. Null on the
 * viewer's own lines, and wherever one person uses the server (`viewer` null). A named line with no `id` was written by
 * the server or an app, so it is nobody's own. */
export function otherSpeaker(message: { role: string; sender?: { name: string; id?: string } }, viewer: string | null): string | null {
  if (!viewer || message.role !== "user" || !message.sender || message.sender.id === viewer) return null;
  return message.sender.name.trim() || null;
}
