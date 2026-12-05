/**
 * Call a browser API whose failure doesn't matter (a badge colour, the shortcut list), and get
 * undefined if it throws, rejects, doesn't exist or takes longer than `ms`. Safari returns nothing
 * instead of a promise from some of these (so `api().catch(...)` itself throws there), and a call
 * that never settles must not hold up the state lock.
 */
export async function quietly<T>(call: () => T | Promise<T> | undefined, ms = 1000): Promise<T | undefined> {
  try {
    return await within(Promise.resolve().then(call), ms, undefined);
  } catch {
    return undefined;
  }
}

/** `p`, or `fallback` if it hasn't settled after `ms`. */
export function within<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<F>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
