import { Client } from 'pg';

export type TaskEventSubscription = { wait: () => Promise<void>; close: () => void };

/** One PostgreSQL connection per API process, independent of SSE connection count.
 * Notifications are only a wakeup hint. A timeout always rechecks the durable log.
 */
export class TaskEventNotifications {
  private client: Client | undefined;
  private connecting = false;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Map<string, Set<() => void>>();
  private count = 0;
  constructor(private readonly connectionString: string, private readonly fallbackMs = 2_000) {}

  subscribe(taskId: string): TaskEventSubscription {
    if (this.stopped || this.count >= 256) throw new Error('Task event subscription capacity exceeded');
    let version = 0;
    let seen = 0;
    let waiter: (() => void) | undefined;
    let closed = false;
    const wake = () => { version += 1; waiter?.(); };
    const group = this.listeners.get(taskId) ?? new Set<() => void>();
    group.add(wake);
    this.listeners.set(taskId, group);
    this.count += 1;
    this.connect();
    return {
      wait: async () => {
        if (closed || version !== seen) { seen = version; return; }
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); waiter = undefined; seen = version; resolve(); };
          const timer = setTimeout(finish, this.fallbackMs);
          waiter = finish;
          if (closed || version !== seen) finish();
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
  notify(taskId: string) { for (const wake of this.listeners.get(taskId) ?? []) wake(); }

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
        if (value && typeof value === 'object' && 'taskId' in value && typeof value.taskId === 'string') this.notify(value.taskId);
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
