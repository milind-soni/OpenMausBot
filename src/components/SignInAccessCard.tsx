

export interface SignInLists {
  admins: string[];
  members: string[];
}

export function normalizeAccessEntry(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!value || /\s/.test(value)) return null;
  if (value.startsWith("@")) return /^@[^@\s]+\.[^@\s]+$/.test(value) ? value : null;
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? value : null;
}

export function withEntry(lists: SignInLists, entry: string, role: "admin" | "member"): SignInLists {
  const admins = lists.admins.filter((item) => item !== entry);
  const members = lists.members.filter((item) => item !== entry);
  return role === "admin" ? { admins: [...admins, entry], members } : { admins, members: [...members, entry] };
}

export function withoutEntry(lists: SignInLists, entry: string): SignInLists {
  return { admins: lists.admins.filter((item) => item !== entry), members: lists.members.filter((item) => item !== entry) };
}
