import {
  createContext,
  type JSX,
  onCleanup,
  onMount,
  useContext,
} from "solid-js";

import { createPosStore, type PosStore } from "./store";

const PosContext = createContext<PosStore>();

export function PosProvider(props: {
  store?: PosStore;
  children: JSX.Element;
}) {
  const store = props.store ?? createPosStore();

  onMount(() => {
    let cleanup: (() => void) | undefined;
    let cancelled = false;

    void store.actions.start().then((stop) => {
      if (cancelled) {
        stop();
        return;
      }
      cleanup = stop;
    });

    onCleanup(() => {
      cancelled = true;
      cleanup?.();
    });
  });

  return (
    <PosContext.Provider value={store}>{props.children}</PosContext.Provider>
  );
}

export function usePos(): PosStore {
  const store = useContext(PosContext);
  if (!store) {
    throw new Error("usePos must be used inside PosProvider");
  }
  return store;
}
