/** Drops arguments a model filled with a blank when it meant to leave them out, before the call is checked. */
import type { Json } from "./agents-client.ts";

function jsonRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The top-level arguments a model may fill with `""` (or spaces) when it means to leave them out, per tool. Only these:
 * elsewhere a blank can be the value itself, such as a cleared room bulletin or a bot's private folder. */
const BLANK_MEANS_LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  coordinate_bots: ["group_id", "reason", "thread", "title", "reply", "done_when", "answers", "files"],
  session_search: ["thread_id", "message_id", "query", "since", "until", "scope"],
  show_html: ["html", "jsx", "path", "title"],
  // A blank text, or a blank old_text where the action needs one, is a mistake the schema names, not "not given".
  memory_update: ["until", "scope"],
};

const blankText = (value: unknown) => typeof value === "string" && !value.trim();
const blankOrNull = (value: unknown) => value === null || blankText(value);

/** A copy of `record` without the given keys where `blank` says they were left out. */
function withoutBlank(record: Json, keys: readonly string[], blank: (value: unknown) => boolean = blankOrNull): Json {
  const out: Json = { ...record };
  for (const key of keys) if (blank(out[key])) delete out[key];
  return out;
}

/** Strict tool-calling engines fill every optional field, so a model choice arrives with effort and variant both set to
 * "" or null; the receiver reads either as a choice and refuses ("choose either a model variant or an effort level"). */
function withoutBlankModelChoice(selection: unknown): unknown {
  let choice = selection;
  if (typeof choice === "string") {
    try {
      const parsed: unknown = JSON.parse(choice);
      if (jsonRecord(parsed)) choice = parsed;
    } catch { /* left for the tool's own refusal */ }
  }
  if (typeof choice === "string") return choice.trim();
  return jsonRecord(choice) ? withoutBlank(choice, ["effort", "variant"]) : choice;
}

/** Same for team setup: a create also carries a blank botId and an update a blank key, which the receiver refuses as
 * unrecognized keys, and optional fields arrive as null. A non-blank one is kept, so a real mistake is still named; an
 * empty string field (a cleared description) is kept too. */
function withoutBlankTeamSetupFields(input: Json): Json {
  const top = withoutBlank(input, ["newTeams", "renameTeams", "deleteEmptyTeams", "sectionOrder", "operations"], (value) => value === null);
  if (!Array.isArray(top.operations)) return top;
  return {
    ...top,
    operations: top.operations.map((operation) => {
      if (!jsonRecord(operation)) return operation;
      const out = withoutBlank(operation, operation.action === "create" ? ["botId"] : operation.action === "update" ? ["key"] : []);
      if (jsonRecord(out.fields)) {
        const fields = withoutBlank(out.fields, Object.keys(out.fields), (value) => value === null);
        if (fields.modelSelection !== undefined) fields.modelSelection = withoutBlankModelChoice(fields.modelSelection);
        out.fields = fields;
      }
      return out;
    }),
  };
}

/** Tools whose model choice (effort / variant) strict engines fill with blanks, and the argument that holds it. */
const MODEL_CHOICE_ARGUMENT: Readonly<Record<string, string>> = { create_bot: "modelSelection", propose_model: "model_selection", start_thread: "model_selection", coordinate_bots: "model_selection" };

export function dropBlankArguments(name: string, input: Json): Json {
  if (!jsonRecord(input)) return input;
  if (name === "propose_team_setup") return withoutBlankTeamSetupFields(input);
  const selectionKey = Object.hasOwn(MODEL_CHOICE_ARGUMENT, name) ? MODEL_CHOICE_ARGUMENT[name] : undefined;
  const withModel = selectionKey && input[selectionKey] !== undefined ? { ...input, [selectionKey]: withoutBlankModelChoice(input[selectionKey]) } : input;
  const keys = Object.hasOwn(BLANK_MEANS_LEFT_OUT, name) ? BLANK_MEANS_LEFT_OUT[name] : undefined;
  const given = keys ? withoutBlank(withModel, keys, blankText) : withModel;
  // append and prefer never use old_text, so a blank or null one there is only "not given".
  return name === "memory_update" && (input.action === "append" || input.action === "prefer") ? withoutBlank(given, ["old_text"]) : given;
}
