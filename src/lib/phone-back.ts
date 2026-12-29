/** Something open on top of the screen that has its own way back: a menu, a dialog, a page inside a column. */
export interface BackLayer {
  steps: number;
  /** Takes one of the steps. */
  back: () => void;
}

const layers: BackLayer[] = [];
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

/** The layer opened last is the first to step back; the function returned takes it away. */
export function openBackLayer(layer: BackLayer): () => void {
  layers.push(layer);
  changed();
  return () => {
    layers.splice(layers.indexOf(layer), 1);
    changed();
  };
}

export function setBackLayerSteps(layer: BackLayer, steps: number): void {
  if (layer.steps === steps) return;
  layer.steps = steps;
  changed();
}

export const backLayerSteps = (): number => layers.reduce((sum, layer) => sum + layer.steps, 0);

export function onBackLayers(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Whether a layer was open and took the step. */
export function stepBackLayer(): boolean {
  const top = layers.at(-1);
  top?.back();
  return top !== undefined;
}

/** What is on a phone's screen that the back button can step back from, nearest first. */
export interface PhoneBackPlace {
  /** The automations calendar, which covers the list and the menu button. */
  calendar: boolean;
  drawerOpen: boolean;
  panelOpen: boolean;
  /** A file or app preview covers the chat; it has its own store, apart from the side panels, and closes with them. */
  preview: boolean;
  /** The apps page is open; it stays open under the list unless back closes it. */
  appsPage: boolean;
  /** Steps the bot list keeps: the open list, and a screen reached from it. */
  drawerSteps: number;
}

export type PhoneBackStep = "calendar" | "drawer" | "panels" | "apps-page";

export function phoneBackSteps(place: PhoneBackPlace): number {
  return (place.calendar ? 1 : 0) + (place.panelOpen || place.preview ? 1 : 0) + place.drawerSteps;
}

/**
 * One back press: the calendar goes back to the automations list, then the open list closes, then the side panels;
 * the apps page reached from the list closes as the list comes back.
 */
export function phoneBackStep(place: PhoneBackPlace): PhoneBackStep {
  if (place.calendar) return "calendar";
  if (place.drawerOpen) return "drawer";
  if (place.panelOpen || place.preview) return "panels";
  return place.appsPage && place.drawerSteps > 0 ? "apps-page" : "drawer";
}
