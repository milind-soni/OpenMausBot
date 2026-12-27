// A page being drawn while its bot still writes it, and the bot's cursor on the canvas.
//
//   host → frame  { jsonrpc: "2.0", method: "mausbot/draw", params: DrawRequest }
//
// The drawing frame holds none of the page's scripts: its HTML so far is laid into the document, changing only what differs.
export const DRAW_METHOD = "mausbot/draw";

export interface DrawRequest {
  /** The page's HTML so far. */
  html?: string;
  /** `html` holds only the designs that are new or changed. */
  add?: boolean;
  /** `html` is the page before the bot's change, laid in without its cursor. */
  base?: boolean;
  done?: boolean;
  /** Designs to show the cursor at, one after another, by their place on the canvas. */
  visit?: number[];
  /** The bot, as its cursor is named. */
  by: string;
}

export const drawMessage = (params: DrawRequest): { jsonrpc: "2.0"; method: string; params: DrawRequest } => ({ jsonrpc: "2.0", method: DRAW_METHOD, params });

/** Asks the canvas to bring an element into view, unless the person has moved the canvas themselves. */
export const CANVAS_REVEAL_EVENT = "mausbot-reveal";
