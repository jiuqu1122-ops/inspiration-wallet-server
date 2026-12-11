import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskEventNotifications } from '../src/modules/ai/task-event-notifications.js';

const connections = vi.hoisted(() => ({ count: 0 }));
vi.mock('pg', () => ({ Client: class {
  constructor() { connections.count += 1; }
  on() { return this; }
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
