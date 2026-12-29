import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  QueuedComposerMessages,
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  doubleEnterSteersQueue,
  queuedImageNeedsStop,
  roomSteersQueued,
  composerSteerSupport,
  steerableQueued,
} from "./ComposerQueuedMessages";
import { citationAttachment, createCitationTextSelector, serializeCitation } from "@/lib/citations";

const oneItem = [{ queueId: "q1", text: "actually stop at 10\nand use the smaller model" }];

describe("composerCanSteerQueuedMessages", () => {
  it("offers Steer only while this unlocked conversation is live and waiting", () => {
    expect(composerCanSteerQueuedMessages(true, false, 1)).toBe(true);
    expect(composerCanSteerQueuedMessages(true, false, 2)).toBe(true);
    expect(composerCanSteerQueuedMessages(true, false, 0)).toBe(false);
    expect(composerCanSteerQueuedMessages(false, false, 1)).toBe(false);
    expect(composerCanSteerQueuedMessages(true, true, 1)).toBe(false);
    expect(composerCanSteerQueuedMessages(true, false, 1, true)).toBe(false);
  });
});

describe("composerSteerSupport", () => {
  it("steers only when the AI account is known and can take a mid-turn message", () => {
    const instances = [
      { instanceId: "steer", capabilities: { queueing: true } },
      { instanceId: "wait", capabilities: { queueing: false } },
    ];
    expect(composerSteerSupport(instances, "steer")).toBe("yes");
    expect(composerSteerSupport(instances, "wait")).toBe("no");
    expect(composerSteerSupport(instances, "missing")).toBe("unknown");
    expect(composerSteerSupport(instances, undefined)).toBe("unknown");
  });
});

describe("roomSteersQueued", () => {
  it("steers when the busy bot can take it or no bot is marked busy, and never falls back to a stop", () => {
    expect(roomSteersQueued(true, "head")).toBe(true);
    expect(roomSteersQueued(false, null)).toBe(true);
    expect(roomSteersQueued(false, undefined)).toBe(true);
    expect(roomSteersQueued(false, "member")).toBe(false);
  });
});

describe("a queued image on an engine that cannot steer images", () => {
  const image = 'Look\n\n<attached-image path="/tmp/a.png" name="a.png" />';
  it("uses Stop and send instead of a Steer that only returns blockedBy images", () => {
    expect(queuedImageNeedsStop(image, false)).toBe(true);
    expect(queuedImageNeedsStop(image, undefined)).toBe(true);
    expect(queuedImageNeedsStop(image, true)).toBe(false);
    expect(queuedImageNeedsStop('File\n\n<attached-file path="/tmp/a.xlsx" name="a.xlsx" />', false)).toBe(false);
    expect(queuedImageNeedsStop(undefined, false)).toBe(false);
    expect(queuedImageNeedsStop(image, false, true)).toBe(false);
  });
});

describe("a room message that cannot steer", () => {
  it("says it stays queued and offers no Stop and send", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { items: oneItem, held: true, onCancel: () => {} }));
    expect(markup).toContain("Queued. Sends when the room&#x27;s current turn finishes.");
    expect(markup).not.toContain("Stop and send");
  });
});

describe("the queued line", () => {
  const capacity = [{ queueId: "q1", text: "later", reason: "capacity" as const }];
  it("says a free slot elsewhere, and on Starter names the plan and the way to a bigger one", () => {
    const line = (props: object) => renderToStaticMarkup(createElement(QueuedComposerMessages, { items: capacity, onCancel: () => {}, ...props }));
    expect(line({})).toContain("Starts when this bot has a free thread slot.");
    const starter = line({ oneThreadPerBot: true, onSeePlans: () => {} });
    expect(starter).toContain("Starter runs one thread at a time per bot");
    expect(starter).toContain("A bigger plan runs more.");
    expect(starter).toContain("See plans");
  });
});

describe("double-Enter steer gesture", () => {
  it("opens the window only when a chip arrives on a busy steer-capable thread", () => {
    const now = 1_000_000;
    expect(doubleEnterSteerWindowExpiresAt(0, 1, true, true, now)).toBe(now + 1_500);
    expect(doubleEnterSteerWindowExpiresAt(1, 1, true, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(2, 1, true, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(0, 1, false, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(0, 1, true, false, now)).toBeNull();
  });

  it("steers on the second Enter only while the composer is empty, a chip waits, and the window is open", () => {
    const now = 1_000_000;
    expect(doubleEnterSteersQueue(now + 1, now, 1, false)).toBe(true);
    expect(doubleEnterSteersQueue(now, now, 1, false)).toBe(false);
    expect(doubleEnterSteersQueue(now + 1, now, 0, false)).toBe(false);
    expect(doubleEnterSteersQueue(now + 1, now, 1, true)).toBe(false);
  });
});

describe("QueuedComposerMessages", () => {
  it("shows a queued message's words exactly as typed, with nothing hidden", () => {
    const text = '<data-context>{"cardId":"c_1"}</data-context>\nOnly show last month';
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { items: [{ queueId: "q", text }], onCancel: () => undefined }));
    expect(markup).toContain("Only show last month");
    expect(markup).toContain("&lt;data-context&gt;");
  });
  it("explains a capacity wait without offering to interrupt another thread", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      items: [{ queueId: "capacity", text: "Run when there is room", reason: "capacity" }],
      onCancel: () => undefined,
    }));
    expect(markup).toContain("Queued. Starts when this bot has a free thread slot.");
    expect(markup).toContain('aria-label="Delete queued message 1 of 1"');
    expect(markup).not.toContain("Steer");
  });
  it("names a queued picture instead of showing its attachment tag and path", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: [{ queueId: "q1", text: 'Use this mockup\n\n<attached-image path="/tmp/uploads/mockup.png" name="mockup.png" />' }],
        onSteer: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain("Use this mockup [image]");
    expect(markup).not.toContain("attached-image");
    expect(markup).not.toContain("/tmp/uploads");
  });
  it("shows the full queued text in an attached, truncated row with real actions", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: oneItem,
        onSteer: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain('aria-label="1 queued message"');
    expect(markup).toContain('aria-label="Queued messages"');
    expect(markup).toContain("actually stop at 10\nand use the smaller model");
    expect(markup).toContain("truncate");
    expect(markup).toContain('aria-label="Steer queued message now"');
    expect(markup).toContain('aria-label="Delete queued message 1 of 1"');
  });

  it("shows readable citation content instead of transport metadata", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: "b1", threadId: "t1", messageId: "m1" },
      createCitationTextSelector("selected 🐭 code", 0, 16)!,
      "explain it",
    );
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      items: [{ queueId: "citation", text: serializeCitation(citation) }],
      onCancel: () => undefined,
    }));
    expect(markup).toContain("selected 🐭 code");
    expect(markup).toContain("explain it");
    expect(markup).not.toContain("omb-citation-v1");
  });

  it("offers Edit on every queued row only when the composer can take the words back", () => {
    const items = [
      { queueId: "q1", text: "first" },
      { queueId: "q2", text: "second" },
    ];
    const withEdit = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      items,
      onCancel: () => undefined,
      onEdit: () => undefined,
    }));
    expect(withEdit).toContain('aria-label="Edit queued message 1 of 2"');
    expect(withEdit).toContain('aria-label="Edit queued message 2 of 2"');
    const withoutEdit = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      items,
      onCancel: () => undefined,
    }));
    expect(withoutEdit).not.toContain("Edit queued message");
  });

  it("shows Stop and send on the button when the engine cannot steer live", () => {
    const base = { items: oneItem, onSteer: () => undefined, onCancel: () => undefined } as const;
    const liveMarkup = renderToStaticMarkup(createElement(QueuedComposerMessages, base));
    expect(liveMarkup).toContain("aria-label=\"Steer queued message now\"");
    const interruptMarkup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { ...base, steerInterrupts: true }),
    );
    expect(interruptMarkup).toContain(">Stop and send</button>");
    expect(interruptMarkup).toContain('aria-label="Stop and send"');
    expect(interruptMarkup).toContain('title="Stop the running turn and any work it handed to other bots, then send this message now"');
    expect(interruptMarkup).not.toContain("aria-label=\"Steer queued message now\"");
  });

  it("capable room chips offer the live head steer, one message at a time", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: [
          { queueId: "q1", text: "first queued in the room" },
          { queueId: "q2", text: "second queued in the room" },
        ],
        onSteer: () => undefined,
        steerMode: "next",
        onCancel: () => undefined,
      }),
    );
    expect(markup).toContain("aria-label=\"Steer the next queued message now\"");
    expect(markup).not.toContain("Stop the running turn");
  });

  it("room chips whose engine cannot steer live say the interrupt truth", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: [
          { queueId: "q1", text: "first queued in the room" },
          { queueId: "q2", text: "second queued in the room" },
        ],
        onSteer: () => undefined,
        steerMode: "next",
        steerInterrupts: true,
        onCancel: () => undefined,
      }),
    );
    expect(markup).toContain(">Stop and send next</button>");
    expect(markup).toContain('aria-label="Stop and send next"');
    expect(markup).toContain('title="Stop the running turn and any work it handed to other bots, then send the next queued message now"');
    expect(markup).not.toContain("aria-label=\"Steer the next queued message now\"");
  });

  it("shows Stop and send all when the action will stop the turn and drain the direct queue", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      items: [{ queueId: "q1", text: "first" }, { queueId: "q2", text: "second" }],
      onSteer: () => undefined,
      onCancel: () => undefined,
      steerInterrupts: true,
    }));
    expect(markup).toContain(">Stop and send all</button>");
    expect(markup).toContain('aria-label="Stop and send all"');
    expect(markup).toContain('title="Stop the running turn and any work it handed to other bots, then send all 2 queued messages now"');
  });

  it("offers Steer on the first message it takes, past a command that keeps waiting", () => {
    const items = [{ queueId: "q1", text: "/swarm compare three shops" }, { queueId: "q2", text: "use euros" }];
    expect(steerableQueued(items, false)).toEqual(items);
    const steerable = steerableQueued(items, true);
    expect(steerable).toEqual([items[1]]);
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { items, steerable, onSteer: () => undefined, onCancel: () => undefined }));
    const [command, ordinary] = markup.split("</li>");
    expect(command).not.toContain("Steer queued message now");
    expect(ordinary).toContain('aria-label="Steer queued message now"');
  });

  it("offers Stop and send where only commands wait", () => {
    const items = [{ queueId: "q1", text: "/setup my inbox" }];
    expect(steerableQueued(items, true)).toEqual([]);
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { items, steerable: [], steerInterrupts: true, onSteer: () => undefined, onCancel: () => undefined }));
    expect(markup).toContain(">Stop and send</button>");
  });

  it("puts the queue-level Steer action on the head only and keeps every delete distinct", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: [
          { queueId: "q1", text: "first" },
          { queueId: "q2", text: "second" },
        ],
        onSteer: () => undefined,
        steerMode: "all",
        onCancel: () => undefined,
      }),
    );

    expect(markup.match(/Steer all 2 queued messages now/g)).toHaveLength(2);
    expect(markup.match(/>Steer all</g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Delete queued message 1 of 2"');
    expect(markup).toContain('aria-label="Delete queued message 2 of 2"');
  });

  it("describes room steering as advancing the next queued message", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: [
          { queueId: "q1", text: "first" },
          { queueId: "q2", text: "second" },
        ],
        onSteer: () => undefined,
        steerMode: "next",
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain('aria-label="Steer the next queued message now"');
    expect(markup).toContain("Steer next");
  });

  it("omits Steer when this conversation cannot be interrupted", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { items: oneItem, onCancel: () => undefined }),
    );

    expect(markup).not.toContain("Steer");
    expect(markup).toContain("actually stop at 10");
  });

  it("says it is steering and prevents a repeated interrupt", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        items: oneItem,
        onSteer: () => undefined,
        steering: true,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain("Steering…");
    expect(markup).toContain("disabled");
  });

  it("renders nothing when the queue is empty", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { items: [], onCancel: () => undefined }),
    );
    expect(markup).toBe("");
  });
});
