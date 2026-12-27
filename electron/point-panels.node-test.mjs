import assert from "node:assert/strict";
import test from "node:test";
import { captureAnchor, cardBounds, displayFor, pageToWindowSize, POINT_CARD } from "./point-panels.mjs";
import { CAPTURE } from "./fixtures/point-capture.mjs";
import { MAIN, LEFT } from "./fixtures/point-capture.mjs";

test("a zoomed page's reported size is scaled to window points, and a missing factor passes the size through", () => {
  assert.deepEqual(pageToWindowSize(250, 63, 1.2), { width: 300, height: 75.6 });
  assert.deepEqual(pageToWindowSize(250, 63, undefined), { width: 250, height: 63 });
  assert.deepEqual(pageToWindowSize(250, 63, 0), { width: 250, height: 63 });
});

test("the input opens under what was pointed at, its left edge on it, else above; inside the work area", () => {
  const { inset, gap } = POINT_CARD;
  const size = { width: 300, height: 76 };
  assert.deepEqual(cardBounds({ x: 100, y: 200, width: 80, height: 24 }, [MAIN], size), { side: "below", bounds: { x: 100 - inset, y: 224 + gap - inset, width: 300, height: 76 } });
  const low = cardBounds({ x: 100, y: 820, width: 80, height: 24 }, [MAIN], size);
  assert.equal(low.side, "above");
  assert.equal(low.bounds.y, 820 - gap + inset - 76);
  const right = cardBounds({ x: 1400, y: 200, width: 30, height: 20 }, [MAIN], size);
  assert.equal(right.bounds.x + right.bounds.width, 1440 - POINT_CARD.margin + inset);
  assert.equal(cardBounds({ x: 100, y: 820, width: 80, height: 24 }, [MAIN], { width: 400, height: 500 }, "below").side, "below", "a side once chosen is kept as the page grows");
  assert.equal(displayFor({ x: -500, y: 100, width: 40, height: 20 }, [MAIN, LEFT]), LEFT);
  assert.equal(displayFor({ x: 5000, y: 100, width: 40, height: 20 }, [LEFT, MAIN]), MAIN);
  const edge = cardBounds({ x: -60, y: -170, width: 50, height: 20 }, [MAIN, LEFT], size);
  assert.ok(edge.bounds.x + edge.bounds.width <= -8 + inset && edge.bounds.y >= -180, JSON.stringify(edge.bounds));
});

test("the input sits under a small element let go over, else under the trail, else under the pointer", () => {
  assert.deepEqual(captureAnchor(CAPTURE), CAPTURE.element.rect);
  assert.deepEqual(captureAnchor({ ...CAPTURE, element: { rect: { x: 0, y: 0, width: 1400, height: 800 } } }), { x: 100, y: 190, width: 40, height: 22 });
  assert.deepEqual(captureAnchor({ ...CAPTURE, path: undefined, element: undefined }), { x: 136, y: 208, width: 8, height: 34 });
  const area = { x: 300, y: 200, width: 400, height: 250 };
  assert.deepEqual(captureAnchor({ ...CAPTURE, what: "area", path: undefined, point: { x: 500, y: 325 }, area, element: { role: "AXButton", rect: { x: 480, y: 315, width: 60, height: 20 } } }), area,
    "the input sits by the box dragged, never over it");
});
