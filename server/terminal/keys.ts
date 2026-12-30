/** One press. `name` is the key ("enter", "up", "a"); `text` is what it types, when it types something. Letters that
 * came together are one press named "text", so a word such as "end" is never the key of that name. */
export interface Key {
  kind: "key";
  name: string;
  text?: string;
  ctrl?: true;
  alt?: true;
  shift?: true;
  /** Nothing else came with it. Pasted or replayed input comes in lumps, a press does not. */
  alone?: true;
}

export type Input =
  | Key
  | { kind: "paste"; text: string }
  | { kind: "focus"; here: boolean }
  /** The terminal's own ink or ground, which it was asked for. */
  | { kind: "colour"; of: "ink" | "ground"; rgb: number }
  /** The terminal named itself: whatever it was asked before this, it has answered. */
  | { kind: "identified" };

const ESC = "\u001b";
const PASTE_END = `${ESC}[201~`;
const LONGEST_REPLY = 4_096;

const CSI = new RegExp(`^${ESC}\\[([<=>?]?)([\\d;:]*)([ -/]*)([@-~])`);
const CSI_UNFINISHED = new RegExp(`^${ESC}\\[[<=>?]?[\\d;:]*[ -/]*$`);
const STRING_START = new RegExp(`^${ESC}[\\]P_^X]`);
const STRING_END = new RegExp(`\u0007|${ESC}\\\\`);
const COLOUR = /^\](1[01]);rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i;
const TYPED = /^\P{Cc}+/u;
/** Alt with an arrow, from a terminal that says Alt by an Escape before the key. */
const ALT_ARROW = new RegExp(`^${ESC}${ESC}[[O]([A-DFH])`);
const ALT_ARROW_UNFINISHED = new RegExp(`^${ESC}${ESC}[[O]?$`);

const BY_LETTER: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", F: "end", H: "home", P: "f1", Q: "f2", S: "f4", E: "center" };
const BY_NUMBER: Record<number, string> = { 1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end" };
const BY_CODE: Record<number, string> = { 9: "tab", 13: "enter", 27: "escape", 127: "backspace", 57414: "enter", 57417: "left", 57418: "right", 57419: "up", 57420: "down", 57421: "pageup", 57422: "pagedown", 57423: "home", 57424: "end", 57426: "delete" };
const KEYPAD = [57399, 57416] as const;
const KEYPAD_TEXT = "0123456789./*-+\r=,";

const SHIFT = 1;
const CTRL = 4;
/** Alt, and Meta, which some terminals say for the same key. */
const ALT = 2 | 8;
const RELEASED = 3;

type Held = Pick<Key, "ctrl" | "alt" | "shift">;
const held = (bits: number): Held => ({ ...(bits & CTRL ? { ctrl: true } : {}), ...(bits & ALT ? { alt: true } : {}), ...(bits & SHIFT ? { shift: true } : {}) });
const key = (name: string, how: Held & { text?: string } = {}): Key => ({ kind: "key", name, ...how });

/** A key by its Unicode code, as the kitty protocol and xterm's modifyOtherKeys send it. `base` is the same key on a
 * Latin layout, so Ctrl-C is Ctrl-C on a Cyrillic keyboard too. */
function byCode(code: number, bits: number, base: number | undefined): Key | undefined {
  const pad = code >= KEYPAD[0] && code <= KEYPAD[1] ? KEYPAD_TEXT[code - KEYPAD[0]] : undefined;
  const name = BY_CODE[code] ?? (pad === "\r" ? "enter" : undefined);
  if (name) return key(name, held(bits));
  if (!pad && (code < 32 || (code >= 0xe000 && code <= 0xf8ff) || code > 0x10ffff)) return undefined;
  const typed = pad ?? String.fromCodePoint(code);
  if (bits & (CTRL | ALT)) return key((base ? String.fromCodePoint(base) : typed).toLowerCase(), held(bits));
  return key(typed, { ...held(bits), text: typed });
}

function control(byte: string): Key {
  switch (byte) {
    case "\r": return key("enter");
    case "\t": return key("tab");
    case "\u007f": return key("backspace");
    case "\b": return key("backspace", { ctrl: true });
    case "\u0000": return key(" ", { ctrl: true });
    default: return key(String.fromCharCode(byte.charCodeAt(0) + (byte.charCodeAt(0) < 27 ? 96 : 64)), { ctrl: true });
  }
}

const channel = (hex: string): number => Math.round((Number.parseInt(hex, 16) / (16 ** hex.length - 1)) * 255);

function reply(said: string): Input | undefined {
  const [, which, red, green, blue] = COLOUR.exec(said) ?? [];
  if (!which) return undefined;
  return { kind: "colour", of: which === "10" ? "ink" : "ground", rgb: (channel(red!) << 16) | (channel(green!) << 8) | channel(blue!) };
}

/** An Enter with text behind it in the same lump ends a pasted line, from a terminal that does not say what is pasted. */
function pastedLines(inputs: readonly Input[]): void {
  const lastText = inputs.findLastIndex((input) => input.kind === "key" && input.text !== undefined);
  for (const input of inputs.slice(0, Math.max(0, lastText))) if (input.kind === "key" && input.name === "enter" && !input.shift && !input.ctrl) input.alt = true;
}

/** Reads a terminal's bytes as they come, in whatever pieces. A sequence it does not know is swallowed: nothing but a
 * key a person pressed or a paste may ever become text. */
export class KeyReader {
  private rest = "";
  private pasted: string | null = null;

  /** What a pause would end: a lone Escape that may begin a sequence, or a paste whose end never came. */
  get waiting(): "key" | "paste" | null {
    return this.pasted !== null ? "paste" : this.rest ? "key" : null;
  }

  feed(bytes: string): Input[] {
    this.rest += bytes;
    const inputs: Input[] = [];
    while (this.rest) {
      const taken = this.pasted === null ? this.next(inputs) : this.paste(inputs);
      if (!taken) break;
      this.rest = this.rest.slice(taken);
    }
    const [only] = inputs;
    if (inputs.length === 1 && only!.kind === "key") only!.alone = true;
    else pastedLines(inputs);
    return inputs;
  }

  /** No more came for a while: what is left is what it looks like. */
  settle(): Input[] {
    const [rest, pasted] = [this.rest, this.pasted];
    this.rest = "";
    this.pasted = null;
    if (pasted !== null) return [{ kind: "paste", text: pasted + rest }];
    if (rest === ESC) return [{ ...key("escape"), alone: true }];
    if (rest.startsWith(ESC + ESC)) {
      this.rest = rest.slice(1);
      return [{ ...key("escape"), alone: true }, ...this.settle()];
    }
    return rest === `${ESC}[` || rest === `${ESC}O` ? [{ ...key(rest[1]!, { alt: true }), alone: true }] : [];
  }

  private paste(inputs: Input[]): number {
    const end = this.rest.indexOf(PASTE_END);
    if (end >= 0) {
      inputs.push({ kind: "paste", text: this.pasted + this.rest.slice(0, end) });
      this.pasted = null;
      return end + PASTE_END.length;
    }
    // The end marker may have come in part.
    const whole = this.rest.length - (PASTE_END.length - 1);
    if (whole <= 0) return 0;
    this.pasted += this.rest.slice(0, whole);
    return whole;
  }

  /** Takes one input off the front; 0 when its end is not here yet. */
  private next(inputs: Input[]): number {
    const { rest } = this;
    if (rest[0] !== ESC) {
      const typed = TYPED.exec(rest)?.[0];
      inputs.push(typed ? key([...typed].length === 1 ? typed : "text", { text: typed }) : control(rest[0]!));
      return typed?.length ?? 1;
    }
    if (rest.length === 1) return 0;
    if (rest[1] === ESC) {
      if (ALT_ARROW_UNFINISHED.test(rest)) return 0;
      const arrow = ALT_ARROW.exec(rest)?.[1];
      inputs.push(arrow ? key(BY_LETTER[arrow]!, { alt: true }) : key("escape"));
      return arrow ? 4 : 1;
    }
    if (STRING_START.test(rest)) return this.string(inputs);
    if (rest[1] === "[") return this.csi(inputs);
    if (rest[1] === "O") {
      if (rest.length < 3) return 0;
      const name = rest[2] === "R" ? "f3" : rest[2] === "M" ? "enter" : BY_LETTER[rest[2]!];
      if (name) inputs.push(key(name));
      return 3;
    }
    const after = TYPED.exec(rest.slice(1))?.[0];
    const [letter] = after ?? "";
    inputs.push(letter ? key(letter.toLowerCase(), { alt: true, ...(letter === letter.toLowerCase() ? {} : { shift: true }) }) : { ...control(rest[1]!), alt: true });
    return 1 + (letter?.length ?? 1);
  }

  private string(inputs: Input[]): number {
    const end = STRING_END.exec(this.rest.slice(2));
    if (!end) return this.rest.length > LONGEST_REPLY ? this.rest.length : 0;
    const said = reply(this.rest.slice(1, 2 + end.index));
    if (said) inputs.push(said);
    return 2 + end.index + end[0].length;
  }

  private csi(inputs: Input[]): number {
    const match = CSI.exec(this.rest);
    if (!match) {
      if (CSI_UNFINISHED.test(this.rest)) return this.rest.length > LONGEST_REPLY ? this.rest.length : 0;
      return 2;
    }
    const [whole, mark, raw, , final] = match;
    // The oldest mouse reports carry three more bytes, which are no keys.
    if (!mark && !raw && final === "M") return this.rest.length < whole.length + 3 ? 0 : whole.length + 3;
    if (whole === `${ESC}[200~`) this.pasted = "";
    else {
      const input = this.sequence(mark!, raw!, final!);
      if (input) inputs.push(input);
    }
    return whole.length;
  }

  private sequence(mark: string, raw: string, final: string): Input | undefined {
    if (mark) return mark === "?" && final === "c" ? { kind: "identified" } : undefined;
    const parts = raw.split(";").map((part) => part.split(":").map((value) => (value ? Number(value) : undefined)));
    const bits = Math.max(0, (parts[1]?.[0] ?? 1) - 1);
    if (parts[1]?.[1] === RELEASED) return undefined;
    switch (final) {
      case "I": return { kind: "focus", here: true };
      case "O": return { kind: "focus", here: false };
      case "Z": return key("tab", { shift: true });
      case "u": return byCode(parts[0]?.[0] ?? 0, bits, parts[0]?.[2]);
      case "~": {
        if (parts[0]?.[0] === 27) return byCode(parts[2]?.[0] ?? 0, bits, undefined);
        const name = BY_NUMBER[parts[0]?.[0] ?? 0];
        return name ? key(name, held(bits)) : undefined;
      }
      default: return BY_LETTER[final] ? key(BY_LETTER[final]!, held(bits)) : undefined;
    }
  }
}
