// Per-key FIFO async lock used for project-level adopt-to-apply serialization and per-file write queues.
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, work: () => Promise<T> | T): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(() => work());
    const nextTail = result.then(
      () => {},
      () => {},
    );
    this.tails.set(key, nextTail);
    void nextTail.finally(() => {
      if (this.tails.get(key) === nextTail) this.tails.delete(key);
    });
    return result;
  }

  async drain(key?: string): Promise<void> {
    if (key !== undefined) {
      await this.tails.get(key);
      return;
    }
    while (this.tails.size > 0) {
      await Promise.all([...this.tails.values()]);
    }
  }
}

export function createProjectLocks() {
  const project = new KeyedLock();
  const file = new KeyedLock();
  return {
    withProject: <T>(projectId: string, work: () => Promise<T> | T) => project.run(projectId, work),
    // Acquires multiple project locks in deterministic lexicographical order to prevent cross-project deadlocks.
    withProjects: <T>(projectIds: readonly string[], work: () => Promise<T> | T): Promise<T> => {
      const ordered = [...new Set(projectIds)].sort();
      const runAt = (index: number): Promise<T> => {
        const id = ordered[index];
        if (id === undefined) return Promise.resolve().then(() => work());
        return project.run(id, () => runAt(index + 1));
      };
      return runAt(0);
    },
    withFile: <T>(absPath: string, work: () => Promise<T> | T) => file.run(absPath, work),
    drain: async () => {
      await project.drain();
      await file.drain();
    },
  };
}

export type ProjectLocks = ReturnType<typeof createProjectLocks>;
