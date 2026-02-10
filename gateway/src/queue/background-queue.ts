export type QueueHandler<T> = (item: T) => Promise<void>;

export class BackgroundQueue<T> {
  private readonly items: T[] = [];
  private running = 0;

  constructor(
    private readonly handler: QueueHandler<T>,
    private readonly options: { concurrency: number; onError: (err: unknown) => void },
  ) {}

  enqueue(item: T) {
    this.items.push(item);
    this.pump();
  }

  size() {
    return this.items.length;
  }

  private pump() {
    while (this.running < this.options.concurrency && this.items.length > 0) {
      const item = this.items.shift()!;
      this.running += 1;
      void this.runOne(item);
    }
  }

  private async runOne(item: T) {
    try {
      await this.handler(item);
    } catch (err) {
      this.options.onError(err);
    } finally {
      this.running -= 1;
      this.pump();
    }
  }
}

