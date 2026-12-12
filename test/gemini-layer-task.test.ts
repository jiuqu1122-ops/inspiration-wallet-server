import { expect, test, vi } from 'vitest';
import { resolveGeminiLayerReply } from '../src/modules/ai/gemini-layer-task.js';
import { geminiLayerImages } from '../src/modules/ai/layer-canvas-adapters.js';

const baseUrl = 'https://gateway.example.test';
const id = 'imgtask_123';
const task = '/v1/images/tasks/' + id;
const result = baseUrl + task + '/result';
const base = 'https://download.example.test/base?token=private';
const front = 'https://download.example.test/front?sig=private';
const assets = [{ download_url: base }, { signed_url: front, url: 'https://ignore.invalid/other' }];
const success = { task_id: id, status: 'success', image_succeeded: 2, image_requested: 2 };
function fixture() {
  const read = vi.fn(async (_url: string, _stage: string, _timeout: number): Promise<unknown> => {
    throw new Error('Unexpected request');
  });
  const onShape = vi.fn(), onTaskId = vi.fn(async (_id: string) => {});
  const run = (input: unknown) => resolveGeminiLayerReply(input, {
    baseUrl, uselg: true, operation: 'split', maxLayers: 6, deadline: Date.now() + 60_000,
    onTaskId, onShape, read, wait: async () => {},
  }).then(reply => geminiLayerImages(reply));
  return { read, onShape, onTaskId, run };
}

test('consumes a single nested manifest in array order without appending previews or URL aliases', async () => {
  const { read, onShape, onTaskId, run } = fixture();
  const reply = { image_task: { ...success, assets }, usage: { request_id: 'other' },
    candidates: [{ content: { parts: [
      { fileData: { fileUri: 'https://preview.example.test/result' } },
      { thought: true, text: 'private' }, { text: 'ignore https://ignored.example.test/' },
    ] } }] };
  await expect(run(reply)).resolves.toEqual([{ url: base }, { url: front }]);
  expect(onTaskId).toHaveBeenCalledExactlyOnceWith(id);
  expect(read).not.toHaveBeenCalled();
  expect(onShape).toHaveBeenCalledWith(expect.objectContaining({
    candidates: 1, parts: 3, fileParts: 1, hiddenParts: 1, textParts: 1, manifest: 2,
  }));
  expect(JSON.stringify(onShape.mock.calls)).not.toMatch(/private|http|imgtask|ignore/);
});

test('ignores a pending preview, retries temporary GETs and preserves the accepted result path across summaries', async () => {
  const { read, onTaskId, run } = fixture();
  read.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }))
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce({ status: 'pending' })
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce({ data: [{ url: base }, { url: front }] });
  await expect(run({ task_id: id, status: 'processing', result_url: task + '/result', assets: [{ url: front }] }))
    .resolves.toEqual([{ url: base }, { url: front }]);
  const status = [baseUrl + task + '?view=summary', 'status'];
  expect(read.mock.calls.map(call => call.slice(0, 2))).toEqual([status, status, [result, 'result'], status, [result, 'result']]);
  expect(onTaskId).toHaveBeenCalledExactlyOnceWith(id);
});

test('uses only task-scoped relative assets and retains the original order', async () => {
  const { run } = fixture();
  const download_url = task + '/assets/0';
  await expect(run({ ...success, assets: [{ download_url }, { signed_url: front }] }))
    .resolves.toEqual([{ url: baseUrl + download_url }, { url: front }]);
});

test('rejects a different identity even on the final result GET without state', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ task_id: 'imgtask_different', assets });
  await expect(run(success)).rejects.toMatchObject({ reason: 'task_mismatch' });
  expect(read).toHaveBeenCalledTimes(1);
});

test('does not accept fewer images than the pending task requested', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ status: 'success', assets });
  await expect(run({ task_id: id, status: 'processing', requested_count: 5, succeeded_count: 0 }))
    .rejects.toMatchObject({ reason: 'incomplete' });
  expect(read).toHaveBeenCalledTimes(1);
});

test('a completed receipt with zero poll delay permits one detail read but no further polling', async () => {
  const first = fixture(), second = fixture();
  const done = { ...success, poll_after_ms: 0 };
  first.read.mockResolvedValueOnce({ assets });
  await expect(first.run(done)).resolves.toEqual([{ url: base }, { url: front }]);
  second.read.mockResolvedValueOnce({ status: 'pending' });
  await expect(second.run(done)).rejects.toMatchObject({ reason: 'task_incomplete' });
  for (const attempt of [first, second]) {
    expect(attempt.read).toHaveBeenCalledExactlyOnceWith(baseUrl + task, 'result', expect.any(Number));
  }
});

test('retains declared layer count through a detail response with missing files', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ assets });
  await expect(run({ media_tasks: [{ kind: 'image', task_id: id, status: 'success', succeeded_count: 5 }] }))
    .rejects.toMatchObject({ reason: 'incomplete' });
  expect(read).toHaveBeenCalledExactlyOnceWith(baseUrl + task, 'result', expect.any(Number));
});

test.each([
  { usage: { request_id: id, image_count: 5 }, prompt: front },
  { media_tasks: [{ ...success, kind: 'image' }, { ...success, kind: 'image' }] },
  { media_tasks: [{ ...success, kind: 'video' }] },
  { task_id: '../not-a-task', status: 'pending' },
  { task_id: id, status: 'failed', assets },
  { ...success, failed_count: 1, assets },
  { ...success, partial_success: true, assets },
  { ...success, image_requested: 4, assets },
  { ...success, assets: [assets[0], { url: front, status: 'failed' }] },
  { ...success, assets: [assets[0], { url: 'http://invalid.example.test/x' }] },
  { ...success, assets: [assets[0], { download_url: '/v1/images/tasks/not-ours/assets/1' }] },
  { ...success, result_url: 'https://other.example.test' + task },
  { ...success, status_url: '/v1/images/tasks/not-ours' },
  { ...success, result_url: '/v1/admin' },
  { task_id: id, status: 'pending', auto_poll: false },
  { task_id: id, status: 'paused', assets },
  { task_id: id, status: 'processing', poll_after_ms: 0 },
  { assets: Array.from({ length: 8 }, () => assets[0]) },
])('does not read incomplete, unrelated or unsafe receipts %#', async input => {
  const { read, run } = fixture();
  await expect(run(input)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
