// For a test that calls a component as a plain function and mocks useStore(): the selector hooks read that mock.
import { useStore, type AppState } from "@/state/store";
import type * as StoreRef from "@/state/store-ref";
import type * as StoreSelect from "@/state/store-select";

export function plainStoreSelect(original?: typeof StoreSelect): typeof StoreSelect {
  return {
    ...original!,
    useStoreSelector: <T,>(selector: (state: AppState) => T) => selector(useStore().state),
    useStoreDispatch: () => useStore().dispatch,
    useStoreActions: () => useStore(),
  };
}

/** The same for useStoreRef: the ref reads the mocked store as it was when the component was drawn. */
export function plainStoreRef(original?: typeof StoreRef): typeof StoreRef {
  const ref = () => {
    const store = useStore();
    return { dispatch: store.dispatch, state: () => store.state };
  };
  return { ...original!, useStoreRef: ref, useOptionalStoreRef: ref };
}
