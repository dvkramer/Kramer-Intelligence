// Enforce the caller's existing AbortSignal even when a transport's read or
// cancellation promise does not settle. No new timeout or retry policy.
export function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    const settle = (fn) => (value) => {
      signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    // Attach both handlers even if the signal has already aborted, so a
    // later transport rejection cannot become unhandled.
    Promise.resolve(promise).then(settle(resolve), settle(reject));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
