export const CHILD_REPORT = "INTERNAL_CHILD_REPORT";
export const LATE_CHILD_REPORT = "INTERNAL_LATE_CHILD_REPORT";

export function claudeChildFrame(type: string, fields: Record<string, unknown> = {}) {
  return { type, parent_tool_use_id: "task-child", agent_id: "helper", session_id: "child-native-session", ...fields };
}

export function claudeSubagentReports() {
  return {
    before: [
      claudeChildFrame("stream_event", { event: { type: "content_block_delta", delta: { type: "text_delta", text: CHILD_REPORT } } }),
      ...Array.from({ length: 5 }, (_, index) => claudeChildFrame("assistant", {
        parent_tool_use_id: `task-child-${index}`,
        message: { role: "assistant", content: [{ type: "text", text: `${CHILD_REPORT} ${index}\n${"Research evidence. ".repeat(900)}` }] },
      })),
    ],
    after: [claudeChildFrame("assistant", { message: { role: "assistant", content: [{ type: "text", text: LATE_CHILD_REPORT }] } })],
  };
}
