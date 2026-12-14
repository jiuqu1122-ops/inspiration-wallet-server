import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskEventNotifications } from '../src/modules/ai/task-event-notifications.js';

const connections = vi.hoisted(() => ({
  count: 0,
  emit: (_message: { channel: string; payload: string }) => {},
  drop: () => {},
}));
vi.mock('pg', () => ({ Client: class {
  constructor() { connections.count += 1; }
  on(name: string, fn: () => void) {
    if (name === 'notification') connections.emit = fn;
    if (name === 'end') connections.drop = fn;
    return this;
  }
  async connect() {}
  async query() {}
  async end() {}
} }));
afterEach(() => { vi.useRealTimers(); connections.count = 0; });

describe('shared task event notification listener', () => {
  it('shares one listener connection across subscriptions and wakes all readers of a task', async () => {
    vi.useFakeTimers();
    const notifications = new TaskEventNotifications('postgresql://test');
    const one = notifications.subscribe('task-a');
    const two = notifications.subscribe('task-a');
    const other = notifications.subscribe('task-b');
    expect(connections.count).toBe(1);
    let woke = 0;
    const waits = [one.wait().then(() => { woke += 1; }), two.wait().then(() => { woke += 1; })];
    notifications.notify('task-a');
    await Promise.all(waits);
    expect(woke).toBe(2);
    one.close(); two.close(); other.close(); await notifications.close();
  });
  it('rechecks after missed notifications and does not miss a notification between read and wait', async () => {
    vi.useFakeTimers();
    const notifications = new TaskEventNotifications('postgresql://test', 2_000);
    const reader = notifications.subscribe('task');
    await vi.advanceTimersByTimeAsync(0);
    await reader.wait();
    let checks = 0;
    const pending = reader.wait().then(() => { checks += 1; });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(checks).toBe(1);
    notifications.notify('task');
    await reader.wait();
    reader.close(); await notifications.close();
  });
});

describe('confirmed sequence notifications', () => {
  const emit = (sequence: unknown) => connections.emit({
    channel: 'agent_task_events', payload: JSON.stringify({ taskId: 'task', sequence }),
  });
  it('filters only confirmed hints per reader and never resets the timeout for old hints', async () => {
    vi.useFakeTimers();
    const notifications = new TaskEventNotifications('postgresql://test');
    const fast = notifications.subscribe('task');
    const slow = notifications.subscribe('task');
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([fast.wait(), slow.wait()]);
    const high = 9007199254740993n;
    emit(high.toString()); // arrived while reading, already present in the fast reader's page
    let woke = false;
    const wait = fast.wait(high).then(() => { woke = true; });
    await slow.wait(high - 1n);
    await vi.advanceTimersByTimeAsync(1999);
    emit(high.toString());
    emit((high - 1n).toString());
    await vi.advanceTimersByTimeAsync(0);
    expect(woke).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    const newer = fast.wait(high);
    emit((high + 1n).toString());
    await newer;
    fast.close(); slow.close(); await notifications.close();
  });

  it('treats absent or invalid sequences and LISTEN reconnect as mandatory durable rechecks', async () => {
    vi.useFakeTimers();
    const notifications = new TaskEventNotifications('postgresql://test', 10000);
    const reader = notifications.subscribe('task');
    await vi.advanceTimersByTimeAsync(0);
    await reader.wait();
    for (const value of [undefined, null, '01', '-1', '1.5', 1, '9223372036854775808']) {
      emit(value);
      await reader.wait(20n);
    }
    emit('9223372036854775807');
    await reader.wait(20n);
    const next = reader.wait(20n);
    emit('21');
    await next;
    let wakes = 0;
    const again = reader.wait(21n).then(() => { wakes++; });
    connections.drop();
    await vi.advanceTimersByTimeAsync(1999);
    expect(wakes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await again;
    expect(connections.count).toBe(2);
    reader.close(); await notifications.close();
  });

  it('preserves the subscriber limit and releases capacity on close even with an outstanding wait', async () => {
    vi.useFakeTimers();
    const notifications = new TaskEventNotifications('postgresql://test');
    const readers = Array.from({ length: 256 }, () => notifications.subscribe('task'));
    expect(() => notifications.subscribe('other')).toThrow('capacity');
    const waiting = readers[0]!.wait(7n);
    readers[0]!.close(); readers[0]!.close();
    await waiting;
    notifications.subscribe('other').close();
    for (const reader of readers) reader.close();
    await notifications.close();
  });
});
