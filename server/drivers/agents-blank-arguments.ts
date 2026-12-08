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
  // A blank id is how a model leaves it out: it makes a page or widget rather than updating one.
  show_html: ["app_id", "html", "jsx", "path"],
  show_widget: ["widget_id"],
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
  return jsonRecord(selection) ? withoutBlank(selection, ["effort", "variant"]) : selection;
}

/** Same for team setup: a create also carries a blank botId and an update a blank key, which the receiver refuses as
 * unrecognized keys, and optional fields arrive as null. A non-blank one is kept, so a real mistake is still named; an
 * empty string field (a cleared description) is kept too. */
function withoutBlankTeamSetupFields(input: Json): Json {
  if (!Array.isArray(input.operations)) return input;
  return {
    ...input,
    operations: input.operations.map((operation) => {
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
const MODEL_CHOICE_ARGUMENT: Readonly<Record<string, string>> = { create_bot: "modelSelection", propose_model: "model_selection", start_thread: "model_selection" };

export function dropBlankArguments(name: string, input: Json): Json {
  if (!jsonRecord(input)) return input;
  if (name === "propose_team_setup") return withoutBlankTeamSetupFields(input);
  const selectionKey = Object.hasOwn(MODEL_CHOICE_ARGUMENT, name) ? MODEL_CHOICE_ARGUMENT[name] : undefined;
  if (selectionKey && input[selectionKey] !== undefined) return { ...input, [selectionKey]: withoutBlankModelChoice(input[selectionKey]) };
  const keys = Object.hasOwn(BLANK_MEANS_LEFT_OUT, name) ? BLANK_MEANS_LEFT_OUT[name] : undefined;
  const given = keys ? withoutBlank(input, keys, blankText) : input;
  // append and prefer never use old_text, so a blank or null one there is only "not given".
  return name === "memory_update" && (input.action === "append" || input.action === "prefer") ? withoutBlank(given, ["old_text"]) : given;
}

/** Members called by their own name that need an id: a call that left it out or blank is refused, not run as the
 * other member (update_html with a blank app_id must not make a new page). */
const ID_MEMBER_REFUSAL: Readonly<Record<string, string>> = {
  session_read: "Reading a message needs both thread_id and message_id, copied from a session_search hit.",
  update_html: "app_id: is required, the id show_html returned.",
  update_widget: "widget_id: is required, the id show_widget returned.",
};

/** The refusal for a call named for an id member (`called`) whose id dropBlankArguments left out, so `member`, what the
 * call now goes by, is another member. */
export function blankIdRefusal(called: string, member: string): string | undefined {
  return called !== member && Object.hasOwn(ID_MEMBER_REFUSAL, called) ? ID_MEMBER_REFUSAL[called] : undefined;
}
