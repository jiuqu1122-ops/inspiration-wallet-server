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
  const onShape = vi.fn(), onTaskId = vi.fn(async (_id: string) => {}), onAssetFallbacks = vi.fn();
  const run = (input: unknown) => resolveGeminiLayerReply(input, {
    baseUrl, uselg: true, operation: 'split', maxLayers: 6, deadline: Date.now() + 60_000,
    onTaskId, onShape, onAssetFallbacks, read, wait: async () => {},
  }).then(reply => geminiLayerImages(reply));
  return { read, onShape, onTaskId, onAssetFallbacks, run };
}

test('keeps only verified download aliases for the same task, separate from ordered images and diagnostics', async () => {
  const { run, onShape, onAssetFallbacks } = fixture();
  const file = task + '/assets/variant-0.png?download=1';
  const backup = baseUrl + file;
  await expect(run({ ...success, assets: [
    { signed_url: base, download_url: file, url: backup },
    { signed_url: front, download_url: '/v1/images/tasks/another/assets/0.png', url: 'https://other.example.test' + file },
  ] })).resolves.toEqual([{ url: base }, { url: front }]);
  expect(onAssetFallbacks.mock.calls).toEqual([[base, [backup]]]);
  expect(JSON.stringify(onShape.mock.calls)).not.toMatch(/private|variant|download/);
});

test.each(['a.png%2fother', 'a.svg', 'a.png/path', 'a.jpg#fragment', '../admin'])(
  'ignores unsafe task aliases ending in %s', async suffix => {
    const { run, onAssetFallbacks } = fixture();
    await run({ ...success, assets: [assets[0], { signed_url: front, download_url: task + '/assets/' + suffix }] });
    expect(onAssetFallbacks).not.toHaveBeenCalled();
  },
);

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

const pendingSplit = { task_id: id, status: 'processing', image_requested: 1, image_succeeded: 0, image_failed: 0 };
const sixFiles = Array.from({ length: 6 }, (_, i) => ({ status: 'success', signed_url: baseUrl + '/layer-' + i }));
const completedSplit = { task_id: id, status: 'success', image_requested: 6, image_succeeded: 6, image_failed: 0,
  result_url: result, assets: sixFiles };

test('uses the confirmed split count from the same task after a one-image estimate', async () => {
  const { read, run, onShape } = fixture();
  read.mockResolvedValueOnce(completedSplit);
  await expect(run(pendingSplit)).resolves.toEqual(sixFiles.map(file => ({ url: file.signed_url })));
  expect(read).toHaveBeenCalledExactlyOnceWith(baseUrl + task + '?view=summary', 'status', expect.any(Number));
  expect(onShape).toHaveBeenLastCalledWith(expect.objectContaining({
    completed: true, manifest: 6, candidates: 0, hasTaskId: true, hasResultUrl: true,
    priorRequested: 1, requested: 6, succeeded: 6, failed: 0,
  }));
  expect(JSON.stringify(onShape.mock.calls)).not.toMatch(/https|imgtask|signed_url/);
});

test('does not freeze the estimate on a status-only response before the task result', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ ...pendingSplit, status: 'dispatching', image_requested: 6 })
    .mockResolvedValueOnce({ task_id: id, status: 'success', result_url: result })
    .mockResolvedValueOnce(completedSplit);
  await expect(run({ ...pendingSplit, status: 'queue' })).resolves.toHaveLength(6);
  expect(read.mock.calls.map(call => call[1])).toEqual(['status', 'status', 'result']);
});

test.each([
  { assets: sixFiles },
  { task_id: id, status: 'success', image_requested: 6, assets: sixFiles },
  { ...completedSplit, media_available: false },
])('requires confirmation when two processing updates disagree %#', async last => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ ...pendingSplit, image_requested: 6 }).mockResolvedValueOnce(last);
  await expect(run(pendingSplit)).rejects.toMatchObject({ reason: 'incomplete', detail: 'changed_count' });
  expect(read).toHaveBeenCalledTimes(2);
});

test('does not let a second success change a confirmed total', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ ...completedSplit, assets: [] })
    .mockResolvedValueOnce({ ...success, image_failed: 0, assets });
  await expect(run(pendingSplit)).rejects.toMatchObject({ reason: 'incomplete', detail: 'changed_count' });
  expect(read).toHaveBeenCalledTimes(2);
});

test('retains the confirmed count when the completed summary links a separate result', async () => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ ...completedSplit, assets: [] })
    .mockResolvedValueOnce({ assets: sixFiles.slice(0, 5) });
  await expect(run(pendingSplit)).rejects.toMatchObject({ reason: 'incomplete', detail: 'manifest_count' });
  expect(read.mock.calls.map(call => call[1])).toEqual(['status', 'result']);
});

test.each([
  { task_id: 'imgtask_unrelated' },
  { task_id: undefined },
  { image_failed: undefined },
  { image_requested: undefined },
  { image_succeeded: undefined },
  { media_available: false },
  { image_succeeded: 5 },
  { image_requested: 1 },
  { image_failed: 1 },
  { partial_success: true },
  { assets: sixFiles.slice(0, 5) },
  { assets: [...sixFiles.slice(0, 5), { ...sixFiles[5], status: 'failed' }] },
  { status: 'failed' },
  { image_requested: 8, image_succeeded: 8 },
])('rejects conflicting or incomplete split results after an initial estimate %#', async patch => {
  const { read, run } = fixture();
  read.mockResolvedValueOnce({ ...completedSplit, ...patch });
  await expect(run(pendingSplit)).rejects.toThrow();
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
