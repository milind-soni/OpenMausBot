// Controls bound to workflows in a page's own markup, so a bot writes any layout and never the wiring:
//
//   <input name="width" type="number" value="4">
//   <button data-run="draw-room" data-with="width" data-into="#note" data-done="{area} m²">Draw</button>
//   <p id="note"></p>
//
//   data-run="workflow"     what it runs: on submit for a form, on change for a field, on click for anything else
//   data-with="a b"         fields sent as arguments, by name or id; a form sends all of its own, a field its own value
//   data-args='{"a":1}'     arguments that never change
//   data-into="#selector"   where to say how it went; without it, the control's title says a failure
//   data-working, data-done what to say meanwhile and after; {key} is a value from the workflow's answer
//
// The control and the data-into element carry data-state: working, done, unchecked (it ran, but nothing confirmed the
// app did it) or failed. Each change also fires a bubbling "mausbot:run" event, for a canvas or a page's own script.
// Listeners sit on the document, so controls a script adds later work too, and a page's own preventDefault() wins.

/** `(window, document, run) => void`, where `run(name, args, field?)` keeps one field's runs in order. Plain ES2017, like the helper it runs in. */
export const APP_BINDINGS_SOURCE = `function (window, document, run) {
  var busy = new WeakMap();
  var fields = new WeakMap();
  var counted = 0;
  var isField = function (element) { return /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName) && !/^(button|submit|reset|image)$/.test(element.type); };
  var valueOf = function (field) {
    if (field.type === "checkbox") return field.checked;
    if (field.type === "number" || field.type === "range") return field.value === "" ? null : Number(field.value);
    if (field.tagName === "SELECT" && field.multiple) return Array.prototype.filter.call(field.options, function (option) { return option.selected; }).map(function (option) { return option.value; });
    return field.value;
  };
  var put = function (args, field, key) {
    if (field.type === "radio") { if (field.checked) args[key] = field.value; else if (!(key in args)) args[key] = null; }
    else args[key] = valueOf(field);
  };
  var fieldsNamed = function (control, name) {
    var all = Array.prototype.filter.call(document.querySelectorAll("input, select, textarea"), function (field) { return field.name === name || field.id === name; });
    var form = control.closest("form");
    var near = all.filter(function (field) { return form && form.contains(field); });
    return near.length ? near : all;
  };
  var gather = function (control) {
    var args = {};
    var fixed = control.getAttribute("data-args");
    if (fixed) {
      var parsed;
      try { parsed = JSON.parse(fixed); } catch (_) { parsed = null; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("This control's data-args is not a JSON object.");
      Object.assign(args, parsed);
    }
    var used = [];
    if (control.tagName === "FORM") {
      Array.prototype.forEach.call(control.elements, function (field) { if (field.name && isField(field) && !field.disabled) { put(args, field, field.name); used.push(field); } });
    } else if (isField(control)) {
      put(args, control, control.name || control.id || "value"); used.push(control);
    }
    (control.getAttribute("data-with") || "").split(/[\\s,]+/).filter(Boolean).forEach(function (name) {
      var fields = fieldsNamed(control, name);
      if (!fields.length) throw new Error("This control needs a field called " + name + ", and the page has none.");
      fields.forEach(function (field) { put(args, field, name); used.push(field); });
    });
    for (var i = 0; i < used.length; i += 1) if (used[i].checkValidity && !used[i].checkValidity()) { if (used[i].reportValidity) used[i].reportValidity(); return null; }
    return args;
  };
  var fill = function (template, result) {
    return template.replace(/\\{(\\w+)\\}/g, function (_, key) {
      var value = key === "result" ? result : result && typeof result === "object" ? result[key] : undefined;
      return value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    });
  };
  var said = function (control, state, answer, error) {
    if (state === "working") return control.getAttribute("data-working") || "Working…";
    if (state === "failed") return error;
    var done = control.getAttribute("data-done");
    var result = answer.result;
    var text = done !== null ? fill(done, result) : typeof result === "string" || typeof result === "number" ? String(result) : "Done";
    return state === "unchecked" ? text + " (not confirmed)" : text;
  };
  var show = function (control, state, answer, error) {
    var text = said(control, state, answer, error);
    var selector = control.getAttribute("data-into");
    var into = null;
    try { into = selector ? document.querySelector(selector) : null; } catch (_) { into = null; }
    control.setAttribute("data-state", state);
    if (state === "working") control.setAttribute("aria-busy", "true"); else control.removeAttribute("aria-busy");
    if (into) {
      into.setAttribute("data-state", state);
      if (!into.hasAttribute("role") && !into.hasAttribute("aria-live")) into.setAttribute("aria-live", "polite");
      into.textContent = text;
    } else if (state === "failed") control.title = text;
    else control.removeAttribute("title");
    control.dispatchEvent(new window.CustomEvent("mausbot:run", { bubbles: true, detail: {
      workflow: control.getAttribute("data-run"), state: state, text: text, result: answer ? answer.result : undefined, error: error
    } }));
  };
  // A second click while one runs is dropped. A field changed meanwhile sends where it ended up, and only that run is shown.
  var start = function (control) {
    var field = isField(control);
    if (busy.has(control) && !field) return;
    var args;
    try { args = gather(control); } catch (error) { show(control, "failed", null, error.message); return; }
    if (!args) return;
    if (field && !fields.has(control)) fields.set(control, "field-" + (counted += 1));
    var mine = {};
    busy.set(control, mine);
    show(control, "working");
    var ended = function (state, answer, error) {
      if (busy.get(control) !== mine) return;
      busy.delete(control);
      show(control, state, answer, error);
    };
    run(control.getAttribute("data-run"), args, fields.get(control)).then(function (answer) {
      ended(answer && answer.checked ? "done" : "unchecked", answer || {});
    }, function (error) {
      ended("failed", null, error && error.message ? error.message : "It did not work.");
    });
  };
  var bound = function (event) {
    var target = event.target;
    var control = !event.defaultPrevented && target && target.closest ? target.closest("[data-run]") : null;
    return control && control.getAttribute("data-run") ? control : null;
  };
  document.addEventListener("click", function (event) {
    var control = bound(event);
    if (!control || control.tagName === "FORM" || isField(control)) return;
    if (control.tagName === "A" || control.type === "submit") event.preventDefault();
    if (control.disabled || control.getAttribute("aria-disabled") === "true") return;
    start(control);
  });
  document.addEventListener("change", function (event) {
    var control = bound(event);
    if (control && control === event.target && isField(control)) start(control);
  });
  document.addEventListener("submit", function (event) {
    var control = bound(event);
    if (!control || control.tagName !== "FORM") return;
    event.preventDefault();
    start(control);
  });
}`;

/** The workflows a page's markup binds: a bot that wrote data-run has said what the page runs. */
export function boundRuns(html: string): string[] {
  return [...new Set([...html.matchAll(/\bdata-run\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)].map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((name) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)))];
}
