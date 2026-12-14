import { Client } from 'pg';

type Wake = (sequence?: bigint) => void;

function notificationSequence(value: unknown) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(value)) return undefined;
  const sequence = BigInt(value);
  return sequence <= 9_223_372_036_854_775_807n ? sequence : undefined;
}

export type TaskEventSubscription = { wait: (confirmedThrough?: bigint) => Promise<void>; close: () => void };

/** One PostgreSQL connection per API process, independent of SSE connection count.
 * Notifications are only a wakeup hint. A timeout always rechecks the durable log.
 */
export class TaskEventNotifications {
  private client: Client | undefined;
  private connecting = false;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Map<string, Set<Wake>>();
  private count = 0;
  constructor(private readonly connectionString: string, private readonly fallbackMs = 2_000) {}

  subscribe(taskId: string): TaskEventSubscription {
    if (this.stopped || this.count >= 256) throw new Error('Task event subscription capacity exceeded');
    // Only the reader can confirm a durable sequence. Never let an
    // untrusted future hint advance the cursor or suppress a later wake.
    let confirmed = -1n;
    let pending = -1n;
    let force = false;
    let waiter: (() => void) | undefined;
    let closed = false;
    const wake: Wake = sequence => {
      if (closed || (sequence !== undefined && sequence <= confirmed)) return;
      if (waiter) { waiter(); return; }
      // A commit may arrive between reading a snapshot and starting to wait.
      if (sequence === undefined) force = true;
      else if (sequence > pending) pending = sequence;
    };
    const group = this.listeners.get(taskId) ?? new Set<Wake>();
    group.add(wake);
    this.listeners.set(taskId, group);
    this.count += 1;
    this.connect();
    return {
      wait: async through => {
        if (through !== undefined) confirmed = through;
        const reread = force || pending > confirmed;
        force = false;
        pending = -1n;
        if (closed || reread) return;
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); waiter = undefined; resolve(); };
          const timer = setTimeout(finish, this.fallbackMs);
          waiter = finish;
        });
      },
      close: () => {
        if (closed) return;
        closed = true;
        group.delete(wake);
        if (!group.size) this.listeners.delete(taskId);
        this.count -= 1;
        waiter?.();
      },
    };
  }

  /** Also used by deterministic tests for duplicate and lost notification delivery. */
  notify(taskId: string, sequence?: bigint) {
    for (const wake of this.listeners.get(taskId) ?? []) wake(sequence);
  }

  private connect() {
    if (this.stopped || this.connecting || this.client || !this.count) return;
    this.connecting = true;
    const client = new Client({ connectionString: this.connectionString, connectionTimeoutMillis: 2_000,
      application_name: 'agent-task-events', keepAlive: true });
    const failed = () => {
      if (this.client !== client) return;
      this.client = undefined;
      void client.end().catch(() => undefined);
      if (!this.stopped && this.count && !this.retry) this.retry = setTimeout(() => {
        this.retry = undefined;
        this.connect();
      }, 2_000);
    };
    this.client = client;
    client.on('error', failed);
    client.on('end', failed);
    client.on('notification', message => {
      if (message.channel !== 'agent_task_events' || !message.payload || message.payload.length > 200) return;
      try {
        const value: unknown = JSON.parse(message.payload);
        if (value && typeof value === 'object' && 'taskId' in value && typeof value.taskId === 'string') {
          this.notify(value.taskId, notificationSequence('sequence' in value ? value.sequence : undefined));
        }
      } catch { /* Untrusted notifications cannot change or replace the event log. */ }
    });
    void client.connect().then(() => client.query('LISTEN agent_task_events')).then(() => {
      // Cover events committed while a new/reconnecting LISTEN socket was becoming ready.
      for (const taskId of this.listeners.keys()) this.notify(taskId);
    }).catch(failed).finally(() => {
      this.connecting = false;
      if (this.stopped) void client.end().catch(() => undefined);
    });
  }

  async close() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    for (const taskId of this.listeners.keys()) this.notify(taskId);
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => undefined);
  }
}
