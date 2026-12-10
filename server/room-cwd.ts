/** An undefined memberDefault means the engine runs off-host, so it never takes the room's host folder. */
export async function groupTurnCwd(
  memberDefault: string | undefined,
  pinRoomCwd: () => string | null | Promise<string | null>,
): Promise<string | undefined> {
  if (memberDefault === undefined) return undefined;
  return (await pinRoomCwd()) ?? memberDefault;
}
