/**
 * Layout classes for the desktop chat header row. With the Chat activity control shown, the row keeps
 * that control's intrinsic width and wraps whole groups below 44rem, so long translations (Russian
 * "Активность чата") never wrap onto the bot identity or run under the context controls.
 */
export function chatHeadLayout(phone: boolean, activityHeader: boolean) {
  if (phone) return { row: "gap-2", identity: "flex-1", controls: "" };
  if (activityHeader) {
    return {
      row: "gap-x-2 @max-[44rem]/chathead:flex-wrap @max-[44rem]/chathead:gap-y-1 @min-[44rem]/chathead:grid @min-[44rem]/chathead:grid-cols-[minmax(min-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)]",
      identity: "max-w-full @max-[44rem]/chathead:basis-full @min-[44rem]/chathead:col-start-2 @min-[44rem]/chathead:justify-self-center",
      controls: "max-w-full @max-[44rem]/chathead:ms-auto @max-[44rem]/chathead:flex-wrap @max-[44rem]/chathead:justify-end @min-[44rem]/chathead:col-start-3 @min-[44rem]/chathead:justify-self-end",
    };
  }
  return {
    row: "@max-[30rem]/chathead:flex-wrap @max-[30rem]/chathead:gap-y-1 @min-[30rem]/chathead:grid @min-[30rem]/chathead:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(max-content,1fr)]",
    identity: "@max-[30rem]/chathead:basis-full @min-[30rem]/chathead:col-start-2 @min-[30rem]/chathead:justify-self-center",
    controls: "@max-[30rem]/chathead:ml-auto @max-[30rem]/chathead:flex-wrap @max-[30rem]/chathead:justify-end @min-[30rem]/chathead:col-start-3 @min-[30rem]/chathead:justify-self-end",
  };
}
