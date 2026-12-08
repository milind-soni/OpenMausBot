import { contactAddress } from "../../shared/contact-address";
import { isOwnerOrAdmin, type SessionState } from "./session";

export interface DevsContactFacts {
  session: SessionState | null;
  profileEmail: string | undefined;
  team: boolean;
  usageData: boolean;
}

export function asksDevsEmail({ session, profileEmail, team, usageData }: DevsContactFacts): boolean {
  if (team || !usageData || !isOwnerOrAdmin(session) || contactAddress(profileEmail)) return false;
  return session?.kind !== "session" || !contactAddress(session.email);
}
