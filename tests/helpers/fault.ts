/** Wrap `fn` so its `n`th call (1-based) throws `error` instead of running. */
export function failOnCall<A extends unknown[], R>(
  fn: (...args: A) => R,
  n: number,
  error: Error = new Error(`injected failure on call ${n}`),
): ((...args: A) => R) & { calls: number } {
  const wrapped = ((...args: A) => {
    wrapped.calls += 1;
    if (wrapped.calls === n) throw error;
    return fn(...args);
  }) as ((...args: A) => R) & { calls: number };
  wrapped.calls = 0;
  return wrapped;
}

/** A gate that holds every caller of `wait()` until `count` have arrived, then releases them together. */
export function barrier(count: number): { wait: () => Promise<void> } {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  return {
    wait: () => {
      arrived += 1;
      if (arrived >= count) release();
      return open;
    },
  };
}
