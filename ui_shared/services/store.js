/**
 * Reactive Store & Shared Helpers for ITP Services Layer.
 * Không chứa DOM; chạy được cả trên Browser lẫn Node.js unit test.
 */
export function fmtBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(2)} ${u[i]}`;
}

export function createEmitter() {
  const map = new Map();
  return {
    on(event, fn) {
      if (!map.has(event)) map.set(event, new Set());
      map.get(event).add(fn);
      return () => map.get(event)?.delete(fn);
    },
    emit(event, payload) {
      const set = map.get(event);
      if (!set) return;
      for (const fn of set) {
        try {
          fn(payload);
        } catch {}
      }
    },
  };
}

export function createStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();
  return {
    getState: () => state,
    setState(patchOrFn) {
      const next = typeof patchOrFn === "function" ? patchOrFn(state) : { ...state, ...patchOrFn };
      state = next;
      for (const fn of listeners) {
        try {
          fn(state);
        } catch {}
      }
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
