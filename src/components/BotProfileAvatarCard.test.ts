import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot } from "@/state/store";
import { MASCOT_BODY_IDS, MASCOT_BODIES } from "../../shared/mascot-bodies";
import { CARVED_BODIES, DIWALI_BODY_IDS, HALLOWEEN_BODY_IDS } from "../../shared/carved-bodies";
import { winkfoldPackBodies } from "../../shared/winkfold-bodies";
import { FESTIVAL_IDS, type FestivalId } from "../../shared/bot-body";
import { BotProfileAvatarCard } from "./BotProfileAvatarCard";

const dress = vi.hoisted(() => ({ festival: null as FestivalId | null }));
vi.mock("@/lib/festival-dress", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/festival-dress")>(),
  useFestivalDress: () => dress.festival,
}));

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Maus",
    title: "Maus",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "local", model: "test-model" },
    messages: [],
    ...overrides,
  };
}

function renderCard(bot: Bot) {
  return renderToStaticMarkup(
    createElement(
      StoreProvider,
      null,
      createElement(BotProfileAvatarCard, {
        bot,
        activeState: "idle",
        mascotMotion: null,
        onPatch: vi.fn(),
      }),
    ),
  );
}

describe("BotProfileAvatarCard body picker", () => {
  it("renders one option per body catalog entry, labeled by name", () => {
    const markup = renderCard(makeBot());

    expect(markup).toContain(">Body<");
    for (const id of MASCOT_BODY_IDS) {
      expect(markup).toContain(`aria-label="Use the ${MASCOT_BODIES[id].name} body"`);
    }
  });

  it("offers Winkfold's avatars one pack at a time, opening on the pack the bot wears", () => {
    const fresh = renderCard(makeBot());
    expect(fresh).toContain(">Winkfold<");
    expect(fresh).toContain('data-winkfold-pack="doodles" aria-pressed="true"');
    expect(fresh).toContain('data-winkfold-bodies="doodles"');
    expect(fresh).toContain('aria-label="Use the Side-Eye body"');

    const wearing = renderCard(makeBot({ mascotBody: "wf-bauhaus-dizzy" }));
    expect(wearing).toContain('data-winkfold-pack="bauhaus" aria-pressed="true"');
    expect(wearing).toContain('data-winkfold-pack="doodles" aria-pressed="false"');
    for (const id of winkfoldPackBodies("bauhaus")) expect(wearing).toContain(`data-winkfold-body="${id.replace("wf-bauhaus-", "bauhaus/")}"`);
    expect(wearing).not.toContain('aria-label="Use the Side-Eye body"');
    expect(wearing).toContain('aria-pressed="true" aria-label="Use the Dizzy body"');
  });

  it("offers each festival's bodies in their own row", () => {
    const markup = renderCard(makeBot({ mascotBody: "jalebi" }));

    expect(markup).toContain(">Halloween<");
    expect(markup).toContain(">Diwali<");
    for (const id of [...HALLOWEEN_BODY_IDS, ...DIWALI_BODY_IDS]) {
      expect(markup).toContain(`aria-label="Use the ${CARVED_BODIES[id].name} body"`);
    }
    expect(markup).toContain(`aria-pressed="true" aria-label="Use the ${CARVED_BODIES.jalebi.name} body"`);
    expect(markup).toContain(`aria-pressed="false" aria-label="Use the ${CARVED_BODIES.witch.name} body"`);
  });

  it("marks the current body pressed and the rest unpressed, defaulting to cursor", () => {
    const markup = renderCard(makeBot());

    expect(markup).toContain(`aria-pressed="true" aria-label="Use the ${MASCOT_BODIES.cursor.name} body"`);
    expect(markup).toContain(`aria-pressed="false" aria-label="Use the ${MASCOT_BODIES.star.name} body"`);
  });

  it("reflects an explicitly chosen body", () => {
    const markup = renderCard(makeBot({ mascotBody: "star" }));

    expect(markup).toContain(`aria-pressed="true" aria-label="Use the ${MASCOT_BODIES.star.name} body"`);
    expect(markup).toContain(`aria-pressed="false" aria-label="Use the ${MASCOT_BODIES.cursor.name} body"`);
  });

  it("offers zoom and drag framing for a custom image", () => {
    const markup = renderCard(makeBot({
      avatarUrl: "/api/attachments/cat.webp",
      avatarCrop: "circle",
      avatarZoom: 1.5,
    }));
    expect(markup).toContain('aria-label="Zoom avatar"');
    expect(markup).toContain("Drag the picture to reposition it");
    expect(markup).toContain("150%");
    expect(markup).toContain("Reset framing");
  });

  it("hides zoom controls for the mascot", () => {
    const markup = renderCard(makeBot());
    expect(markup).not.toContain('aria-label="Zoom avatar"');
  });

  it("hides the body picker for flat crops that have no mascot to wear one", () => {
    const markup = renderCard(makeBot({ avatarCrop: "circle" }));

    expect(markup).not.toContain(">Body<");
    expect(markup).not.toContain(`aria-label="Use the ${MASCOT_BODIES.cursor.name} body"`);
  });

  it("hides the body picker for every flat crop, not just circle", () => {
    for (const crop of ["rounded", "square"] as const) {
      const markup = renderCard(makeBot({ avatarCrop: crop }));

      expect(markup).not.toContain(">Body<");
    }
  });

  it("hides the expression picker for a Winkfold avatar, which has no expressions", () => {
    expect(renderCard(makeBot())).toContain(">Expression<");
    const wearing = renderCard(makeBot({ mascotBody: "wf-bauhaus-dizzy" }));
    expect(wearing).not.toContain(">Expression<");
    expect(wearing).not.toContain("data-expression-label");
  });

  it("keeps the expression picker for a Winkfold avatar dressed in a festival costume", () => {
    const festival = FESTIVAL_IDS[0]!;
    dress.festival = festival;
    try {
      const costumed = renderCard(makeBot({ mascotBody: "wf-bauhaus-dizzy" }));
      expect(costumed).toContain(">Expression<");
      expect(costumed).toContain("data-expression-label");
    } finally {
      dress.festival = null;
    }
  });
});

function colorButton(markup: string, color: string): string {
  const tag = markup.match(new RegExp(`<button[^>]*aria-label="Use ${color} mascot color"[^>]*>`))?.[0];
  expect(tag, `${color} color button`).toBeDefined();
  return tag ?? "";
}

describe("BotProfileAvatarCard color picker", () => {
  it("keeps the color picker for a custom photo in every flat crop", () => {
    for (const crop of ["circle", "rounded", "square"] as const) {
      const markup = renderCard(makeBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: crop, color: "blue" }));

      expect(markup).toContain(">Color<");
      expect(colorButton(markup, "blue")).toContain('aria-pressed="true"');
      expect(colorButton(markup, "green")).toContain('aria-pressed="false"');
      expect(markup).not.toContain(">Expression<");
    }
  });

  it("shows the color picker for the mascot too", () => {
    const markup = renderCard(makeBot());

    expect(markup).toContain(">Expression<");
    expect(markup).toContain(">Color<");
    expect(markup).toContain('aria-label="Use green mascot color"');
  });
});

describe("BotProfileAvatarCard shape and expression labels (#9018)", () => {
  it("hides the photo-only Circle, Rounded and Square shapes for a mascot bot with no photo", () => {
    const markup = renderCard(makeBot());

    expect(markup).not.toContain(">Shape<");
    expect(markup).not.toContain(">Circle<");
    expect(markup).not.toContain(">Rounded<");
    expect(markup).not.toContain(">Square<");
  });

  it("offers every shape once the bot has a custom photo", () => {
    const markup = renderCard(makeBot({ avatarUrl: "/api/attachments/cat.webp" }));

    expect(markup).toContain(">Shape<");
    for (const label of ["Mascot", "Circle", "Rounded", "Square"]) {
      expect(markup).toContain(`>${label}<`);
    }
  });

  it("keeps the shapes for an old bot left on a flat shape without a photo, so it can switch back", () => {
    const markup = renderCard(makeBot({ avatarCrop: "circle" }));

    expect(markup).toContain(">Shape<");
    expect(markup).toContain(">Mascot<");
  });

  it("shows each expression's name as a hover label", () => {
    const markup = renderCard(makeBot());

    for (const name of ["Thinking", "Happy", "Sleeping"]) {
      expect(markup).toMatch(new RegExp(`<span[^>]*data-expression-label[^>]*>${name}</span>`));
    }
  });
});
