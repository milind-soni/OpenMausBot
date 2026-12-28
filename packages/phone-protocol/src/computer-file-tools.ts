/** The file tools on a bot's own computer, each with the older tool whose refusal refuses it too, or null for a tool that
 * reaches nothing another one does. Security invariant: a tool that shows or changes what is in a file names one, or a
 * bot refused the older tool gets the same result through the newer. */
export const COMPUTER_FILE_TOOL_REFUSED_WITH = {
  list_files: null,
  read_file: null,
  write_file: null,
  edit_file: "write_file",
  search_text: "read_file",
  make_folder: null,
} as const;

export type ComputerFileTool = keyof typeof COMPUTER_FILE_TOOL_REFUSED_WITH;

/** The names in a deny list that refuse this computer tool. */
export function computerToolRefusals(name: string): string[] {
  const older = Object.hasOwn(COMPUTER_FILE_TOOL_REFUSED_WITH, name) ? COMPUTER_FILE_TOOL_REFUSED_WITH[name as ComputerFileTool] : null;
  return older ? [name, older] : [name];
}
