// For a test that draws a card by itself: a store around it that holds still.
import { createElement, type Dispatch, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Action, AppState } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";

interface StillStore {
  state?: Partial<AppState>;
  dispatch?: Dispatch<Action>;
}

export function inStore(child: ReactNode, { state, dispatch = () => {} }: StillStore = {}): ReactElement {
  const still = { config: null, bots: [], ...state } as Partial<AppState> as AppState;
  const source: StoreSource = {
    getState: () => still,
    subscribe: () => () => {},
    dispatch,
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  return createElement(StoreSourceContext.Provider, { value: source }, child);
}

/** What a component returns, to be read as a plain tree: it is called inside a render, so its hooks work. */
export function treeInStore(draw: () => ReactNode, store?: StillStore): ReactNode {
  const drawn: { tree?: ReactNode } = {};
  const Drawn = () => {
    drawn.tree = draw();
    return drawn.tree;
  };
  renderToStaticMarkup(inStore(createElement(Drawn), store));
  return drawn.tree;
}
