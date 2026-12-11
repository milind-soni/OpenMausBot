type PermissionOption = { optionId?: string; kind?: string; name?: string };

export function acpPermissionOptions(raw: unknown, directory: boolean, displayName: string, warn: (message: string) => void) {
  const offered: PermissionOption[] = Array.isArray(raw) ? raw : [];
  // Security: allow_always would grant a directory wrapper, not the resolved action.
  const options = directory ? offered.filter((option) => option.kind === "allow_once" || option.kind === "reject_once") : offered;
  return {
    options,
    optionFor: (want: "allow" | "reject") =>
      options.find((option) => option.kind === `${want}_once` && typeof option.optionId === "string")?.optionId
        ?? options.find((option) => String(option.kind ?? "").startsWith(want) && typeof option.optionId === "string")?.optionId
        ?? null,
    optionAlways: options.find((option) => option.kind === "allow_always" && typeof option.optionId === "string")?.optionId ?? null,
    cancelled: { outcome: { outcome: "cancelled" } },
    missing: (want: string) => warn(`${displayName} offered no "${want}" permission option — cancelling the request instead of guessing`),
  };
}
