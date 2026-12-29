// A long markdown answer the fake engine streams in small chunks, after a run of tool calls.
const LONG_REPLY = Array.from({ length: 14 }, (_, i) => [
  `## Part ${i + 1}`,
  `This section walks through **step ${i + 1}** of the plan with enough words to wrap a few lines in the chat, a [link](https://example.com/${i}) and \`inline code\`.`,
  "- one point\n- another point with more detail\n- a third point",
  i % 3 === 0 ? `\`\`\`ts\n${Array.from({ length: 10 }, (_, line) => `const value${line} = compute(${line}, "part-${i}");`).join("\n")}\n\`\`\`` : "",
  i % 4 === 1 ? "| Name | Count | Share |\n|---|---:|---:|\n| Alpha | 12 | 40% |\n| Beta | 9 | 30% |\n| Gamma | 9 | 30% |" : "",
].filter(Boolean).join("\n\n")).join("\n\n");
const TOOL_CALLS = ["Bash", "Read", "Grep", "WebFetch", "Edit", "Bash"].map((name, i) => ({ name, input: { command: `step ${i}` }, ok: true }));
export const STREAM_ENV = {
  FAKE_CLAUDE_REPLIES: JSON.stringify([LONG_REPLY, LONG_REPLY, LONG_REPLY]),
  FAKE_CLAUDE_STREAM_CADENCE: "6:10",
  FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(TOOL_CALLS),
};
const PARTS = Array.from({ length: 14 }, (_, i) => `step ${i + 1} of the plan`), LAST = PARTS.at(-1);
const asks = (element: string, test: string) => `((text) => ${test})(${element}?.textContent ?? "")`;
/** An expression for the page: does this element show the reply from its first part to the last cell of its last table? */
export const replyStands = (element: string) => asks(element, `${JSON.stringify(PARTS)}.every((part) => text.includes(part)) && /Gamma\\s*9\\s*30%/.test(text.slice(text.lastIndexOf("${LAST}")))`);
/** Does it show the first parts while the last one is still to come? */
export const replyComes = (element: string) => asks(element, `text.includes("${PARTS[1]}") && !text.includes("${LAST}")`);
