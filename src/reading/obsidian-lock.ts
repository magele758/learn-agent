import path from "node:path";

const operations = new Map<string, Promise<void>>();

// A privacy change and a clip review can both replace evidence files for the same workspace.
export async function withVaultLock<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const previous = operations.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => {}, () => {});
  operations.set(key, tail);
  try {
    return await result;
  } finally {
    if (operations.get(key) === tail) operations.delete(key);
  }
}
