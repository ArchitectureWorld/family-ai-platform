/** Bounds observation only, not the underlying runtime call. A hung call stays deduplicated
 * until it settles; it cannot multiply with health polling. No errors/credentials are exposed. */
export function createBoundedHealthProbe(probe: (agentRef: string) => Promise<boolean>): (agentRef: string) => Promise<boolean> {
  const cache = new Map<string, { available: boolean; expiresAt: number }>();
  const pending = new Map<string, Promise<boolean>>();
  const ttlMs = 1000;
  const deadlineMs = 150;
  return (agentRef) => {
    const cached = cache.get(agentRef);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.available);
    const existing = pending.get(agentRef);
    if (existing) return existing;
    let resolve!: (available: boolean) => void;
    const observation = new Promise<boolean>(done => { resolve = done; });
    pending.set(agentRef, observation);
    const timer = setTimeout(() => {
      cache.set(agentRef, { available: false, expiresAt: Date.now() + ttlMs });
      resolve(false);
    }, deadlineMs);
    void Promise.resolve().then(() => probe(agentRef)).then(value => value === true, () => false).then(available => {
      clearTimeout(timer);
      cache.set(agentRef, { available, expiresAt: Date.now() + ttlMs });
      pending.delete(agentRef);
      resolve(available);
    });
    return observation;
  };
}
