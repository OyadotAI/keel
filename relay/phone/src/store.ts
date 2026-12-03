// The page's state: one object, replaced on every change, and a hook that redraws on it.
import { useEffect, useState } from "preact/hooks";

export interface Store<T> {
  get(): T;
  set(patch: Partial<T> | ((state: T) => Partial<T>)): void;
  subscribe(listener: () => void): () => void;
}

/** A store holding `initial`. */
export function create<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The part of the store `pick` reads, redrawn when that part changes. */
export function useStore<T, P>(store: Store<T>, pick: (state: T) => P): P {
  const [value, setValue] = useState(() => pick(store.get()));
  useEffect(() => {
    setValue(() => pick(store.get()));
    return store.subscribe(() => setValue(() => pick(store.get())));
  }, [store]);
  return value;
}
