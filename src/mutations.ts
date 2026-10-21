// Local MCP writes and sync writes share one in-process mutation order.
// This complements conflict detection; it is not a lock against other OS processes.
let mutations: Promise<void> = Promise.resolve();

export function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const current = mutations.then(operation);
  mutations = current.then(() => undefined, () => undefined);
  return current;
}
