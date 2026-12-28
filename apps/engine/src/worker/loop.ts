import crypto from 'node:crypto';
import type { EngineConfig } from '../config.js';
import type { DbPool } from '../db/pool.js';
import { claimDeliveries } from './claim.js';
import { dispatchDelivery } from './dispatcher.js';
import { commitDeliveryOutcome } from './outcome.js';
import { reapExhaustedLeases } from './reaper.js';

export interface WorkerOptions {
  pool: DbPool;
  config: EngineConfig;
  workerId?: string;
  fetchImpl?: typeof fetch;
  random?: () => number;
}

export class DeliveryWorker {
  readonly workerId: string;
  private readonly pool: DbPool;
  private readonly config: EngineConfig;
  private readonly fetchImpl?: typeof fetch;
  private readonly random?: () => number;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlightTasks = new Set<Promise<void>>();

  constructor(options: WorkerOptions) {
    this.workerId = options.workerId ?? crypto.randomUUID();
    this.pool = options.pool;
    this.config = options.config;
    this.fetchImpl = options.fetchImpl;
    this.random = options.random;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTasks.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightTasks));
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.tick()
        .then((claimedCount) => {
          const nextDelay = claimedCount > 0 ? 10 : this.config.workerPollIntervalMs;
          this.scheduleNext(nextDelay);
        })
        .catch((err) => {
          console.error(`[worker:${this.workerId.slice(0, 8)}] tick error:`, err);
          this.scheduleNext(this.config.workerPollIntervalMs);
        });
    }, delayMs);
  }

  /**
   * Executes a single reap + claim cycle and spawns concurrent dispatch tasks
   * without blocking the loop on slow destinations. Returns the count claimed.
   */
  async tick(): Promise<number> {
    await reapExhaustedLeases(this.pool, {
      outageFailureThreshold: this.config.outageFailureThreshold,
      outageBackfillWindowMinutes: this.config.outageBackfillWindowMinutes,
    });

    const claimed = await claimDeliveries(this.pool, {
      batchSize: this.config.workerBatchSize,
      workerId: this.workerId,
      leaseBufferMs: this.config.workerLeaseBufferMs,
    });

    for (const delivery of claimed) {
      const task = this.processOne(delivery);
      this.inFlightTasks.add(task);
      task.finally(() => {
        this.inFlightTasks.delete(task);
      });
    }

    return claimed.length;
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightTasks));
    }
  }

  private async processOne(delivery: Awaited<ReturnType<typeof claimDeliveries>>[number]): Promise<void> {
    try {
      const result = await dispatchDelivery(
        delivery,
        this.config.maxResponseSnippetBytes,
        this.fetchImpl,
      );

      await commitDeliveryOutcome(this.pool, delivery, this.workerId, result, {
        outageFailureThreshold: this.config.outageFailureThreshold,
        outageBackfillWindowMinutes: this.config.outageBackfillWindowMinutes,
        random: this.random,
      });
    } catch (err) {
      console.error(
        `[worker:${this.workerId.slice(0, 8)}] failed processing delivery ${delivery.id}:`,
        err,
      );
    }
  }
}
