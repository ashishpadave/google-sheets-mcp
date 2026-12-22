/**
 * An explicit first-in, first-out mutex (ADR-004, "Serialized execution").
 *
 * Each task starts only after every task queued before it has settled, so
 * at most one task runs at a time, including across its `await`s. The
 * Durable Object runtime's input gates do not give this guarantee: other
 * requests run while the object awaits an outbound `fetch()`.
 *
 * A task that throws or rejects releases the queue like one that succeeds:
 * its failure is returned to its own caller and never reaches the next task.
 */
export class SerialQueue {
  #tail: Promise<void> = Promise.resolve();

  /** Runs `task` once every earlier task has settled; settles like it. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
