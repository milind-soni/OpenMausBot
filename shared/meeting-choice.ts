/** The same short label in the call, in the spoken list and when matching a spoken letter. */
export function meetingChoice(label: string, index: number) {
  const prefix = /^\s*([a-l]|\d{1,2})(?:[.):-]\s+|\)\s*)(?=\S)/i.exec(label);
  return { key: prefix ? prefix[1]!.toUpperCase() : String.fromCharCode(65 + index), text: label.slice(prefix?.[0].length ?? 0) };
}
