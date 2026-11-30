// In-process serial queue (a promise-chain mutex). Tasks run one at a time in submission order;
// a task's awaits do not let the next task start. A failed task does not block later ones.

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
