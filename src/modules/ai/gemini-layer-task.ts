import { providerEndpoint } from '../providers/url.js';
import { geminiLayerImages, LayerResultError } from './layer-canvas-adapters.js';
import { jsonRecord, type LayerMode } from './layer-canvas-config.js';
import { imagePollDelayMs, imageRetryAfterMs, imageTaskStopPollingReason, pollAcceptedImageTask,
  type ImageTaskPollOptions, type ImageTaskSnapshot } from './image-task-retry.js';

type Row = Record<string, unknown>;
type Options = {
  baseUrl: string;
  uselg: boolean;
  operation: LayerMode;
  maxLayers: number;
  deadline: number;
  read: ImageTaskPollOptions['read'];
  onTaskId: (id: string) => Promise<void>;
  onShape: (shape: Record<string, number | boolean>) => void;
  onAssetFallbacks?: (source: string, urls: string[]) => void;
  wait?: (ms: number) => Promise<unknown>;
};
const success = /^(?:success|succeeded|complete|completed|done|finished)$/;
const pending = /^(?:queue|queued|pending|processing|dispatching|running|waiting|in_progress|submitted|accepted)$/;
function stateOf(item: Row) {
  const state = item.status ?? item.state ?? '';
  return typeof state === 'string' ? state.trim().toLowerCase() : 'invalid';
}
const nativeReply = (parts: unknown[]) => ({ candidates: [{ content: { parts } }] });

// Keep the log numeric even on malformed responses. Never include arbitrary
// channel strings (in particular signed URLs or the contents of an error).
function diagnosticCount(value: unknown) {
  if (value == null) return -1;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 65 ? value : -2;
}

function confirmsSplitTotal(row: Row, id: string) {
  const requested = row.requested_count ?? row.image_requested;
  return (row.task_id ?? row.taskId) === id && success.test(stateOf(row))
    && typeof requested === 'number' && requested >= 2 && requested === (row.succeeded_count ?? row.image_succeeded)
    && (row.failed_count ?? row.image_failed) === 0 && row.media_available !== false;
}

// Only inspect documented task/result containers. In particular, usage.request_id,
// prompts, reference images and free text are never task controls or output files.
function containers(raw: unknown) {
  const root = jsonRecord(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw);
  const rows = [root];
  for (const key of ['data', 'result', 'response', 'task', 'image_task']) {
    const child = jsonRecord(root[key]);
    if (Object.keys(child).length) rows.push(child);
  }
  for (const row of [...rows]) {
    if (row !== root && row.image_task) rows.push(jsonRecord(row.image_task));
    if (row.media_tasks === undefined) continue;
    if (!Array.isArray(row.media_tasks) || row.media_tasks.length !== 1
      || jsonRecord(row.media_tasks[0]).kind !== 'image') throw new LayerResultError('task_mismatch');
    rows.push(jsonRecord(row.media_tasks[0]));
  }
  return rows;
}

function taskPath(value: unknown, baseUrl: string, id: string, result: boolean) {
  const path = '/v1/images/tasks/' + encodeURIComponent(id);
  const expected = new URL(providerEndpoint(baseUrl, path));
  if (!value) return expected.href + (result ? '' : '?view=summary');
  if (typeof value === 'string' && value.length <= 8192) {
    if (!URL.canParse(value, expected)) throw new LayerResultError('task_mismatch');
    const url = new URL(value, expected);
    if (url.origin === expected.origin && !url.username && !url.password && !url.hash
      && (url.pathname === expected.pathname || (result && url.pathname === expected.pathname + '/result'))) {
      return url.href;
    }
  }
  throw new LayerResultError('task_mismatch');
}

export function isGeminiTaskAsset(url: URL, baseUrl: string, id: string) {
  if (!id || url.username || url.password || url.hash) return false;
  const prefix = new URL(providerEndpoint(baseUrl, '/v1/images/tasks/' + encodeURIComponent(id) + '/assets/'));
  return url.protocol === 'https:' && url.origin === prefix.origin && url.pathname.startsWith(prefix.pathname)
    && /^[a-zA-Z0-9_-]+(?:\.(?:png|webp|jpe?g)|\/content)?$/i.test(url.pathname.slice(prefix.pathname.length));
}

// A signed CDN URL and the task's authenticated download endpoints refer to
// one asset. Keep the latter out of the layer list, logs and stored receipts.
function taskAssetFallbacks(entry: unknown, primary: string, baseUrl: string, id: string) {
  const item = jsonRecord(entry);
  const urls = new Set<string>();
  for (const value of [item.download_url, item.url]) {
    if (typeof value !== 'string' || !value || value.length > 8192
      || !/^(?:https:\/\/|\/(?!\/))/i.test(value) || !URL.canParse(value, baseUrl)) continue;
    const target = new URL(value, baseUrl);
    if (target.href !== primary && isGeminiTaskAsset(target, baseUrl, id)) urls.add(target.href);
  }
  return [...urls];
}

function imagePart(entry: unknown, baseUrl: string, id: string) {
  const item = jsonRecord(entry);
  if (item.error || item.thought || (stateOf(item) && !success.test(stateOf(item)))) {
    throw new LayerResultError('incomplete', 'asset_status');
  }
  const mimeType = item.mime_type ?? item.mimeType;
  const url = item.signed_url || item.download_url || item.url;
  if (typeof url === 'string' && url.startsWith('/')) {
    if (url.length > 8192 || !URL.canParse(url, baseUrl)) throw new LayerResultError('invalid_file');
    const target = new URL(url, baseUrl);
    if (!isGeminiTaskAsset(target, baseUrl, id)) throw new LayerResultError('invalid_file');
    return { fileData: { fileUri: target.href, mimeType } };
  }
  if (url) return { fileData: { fileUri: url, mimeType } };
  if (typeof item.b64_json === 'string' && item.b64_json) return { inlineData: { data: item.b64_json, mimeType } };
  throw new LayerResultError('invalid_file');
}

// A layer manifest is one ordered list. Generic image collectors can reorder URL
// types, suppress duplicates or truncate a list before the billing checks.
export async function resolveGeminiLayerReply(raw: unknown, options: Options) {
  const { baseUrl, operation } = options;
  const minimum = operation === 'split' ? 2 : 1;
  const limit = operation === 'split' ? options.maxLayers + 1 : 65;
  let id = '';
  let expectedCount: number | undefined;
  let pendingCount: number | undefined;
  let pendingCountChanged = false;
  let statusUrl = '';
  let resultUrl = '';
  let detailOnly = false;
  const summarize = (value: unknown): ImageTaskSnapshot => {
    const rows = containers(value);
    const field = (key: string) => rows.find(row => row[key] != null)?.[key];
    const candidates = field('candidates');
    const parts = Array.isArray(candidates) ? jsonRecord(jsonRecord(candidates[0]).content).parts : undefined;
    const manifest = ['assets', 'data', 'images'].flatMap(key => rows.map(row => row[key]))
      .find(list => Array.isArray(list) && list.length);
    const states = rows.map(stateOf).filter(Boolean);
    const state = states.find(s => !success.test(s)) ?? states[0] ?? '';
    const shape = {
      envelopes: rows.length, mediaTasks: Array.isArray(field('media_tasks')), array: Array.isArray(value),
      candidates: Array.isArray(candidates) ? candidates.length : 0, parts: Array.isArray(parts) ? parts.length : 0,
      manifest: Array.isArray(manifest) ? manifest.length : 0, pending: pending.test(state), completed: success.test(state),
      hasTaskId: Boolean(field('task_id') || field('taskId')), hasResultUrl: Boolean(field('result_url')),
      priorRequested: diagnosticCount(expectedCount ?? pendingCount), pendingCountChanged,
      requested: diagnosticCount(field('requested_count') ?? field('image_requested')),
      succeeded: diagnosticCount(field('succeeded_count') ?? field('image_succeeded')),
      failed: diagnosticCount(field('failed_count') ?? field('image_failed')),
      inlineParts: 0, fileParts: 0, textParts: 0, hiddenParts: 0,
    };
    if (Array.isArray(parts)) for (const item of parts) {
      const part = jsonRecord(item);
      if (part.thought === true) { shape.hiddenParts++; continue; }
      if (part.inlineData || part.inline_data) shape.inlineParts++;
      if (part.fileData || part.file_data) shape.fileParts++;
      if (part.text) shape.textParts++;
    }
    options.onShape(shape);
    for (const row of rows) {
      const taskId = row.task_id ?? row.taskId;
      if (taskId == null) continue;
      if (typeof taskId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(taskId)
        || (id && id !== taskId)) throw new LayerResultError('task_mismatch');
      id = taskId;
    }
    const stop = rows.map(imageTaskStopPollingReason).find(Boolean);
    if (rows.some(row => row.error || row.partial_success === true || row.partialSuccess === true
      || Number(row.failed_count ?? 0) > 0 || Number(row.image_failed ?? 0) > 0)
      || states.some(s => !pending.test(s) && !success.test(s))) throw new LayerResultError('incomplete', 'task_status');
    const ready = !pending.test(state);
    const images: string[] = [];
    // generateContent does not specify the number of layers. USELG can report
    // a provisional total while generating. Only a matching successful task
    // with all three counters can replace it. A final count stays immutable
    // across previews, later polls and separate result reads.
    const dynamicSplit = operation === 'split' && (options.uselg || id.startsWith('imgtask_'));
    let declared: number | undefined;
    for (const row of rows) {
      const counts = [row.requested_count, row.image_requested];
      if (ready) counts.push(row.succeeded_count, row.image_succeeded);
      for (const count of counts) {
        if (count == null) continue;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
          || (declared !== undefined && count !== declared)) throw new LayerResultError('incomplete', 'declared_count');
        if (count > limit) throw new LayerResultError('count');
        declared = count;
      }
    }
    if (!ready && dynamicSplit && expectedCount === undefined) {
      if (declared !== undefined) {
        pendingCountChanged ||= pendingCount !== undefined && pendingCount !== declared;
        pendingCount = declared;
      }
    } else if (declared !== undefined) {
      const revised = pendingCountChanged || (pendingCount !== undefined && pendingCount !== declared);
      if ((expectedCount !== undefined && expectedCount !== declared)
        || (revised && !rows.some(row => confirmsSplitTotal(row, id)))) {
        throw new LayerResultError('incomplete', 'changed_count');
      }
      expectedCount = declared;
      pendingCount = undefined;
      pendingCountChanged = false;
    }
    if (ready) {
      // Prefer the complete task manifest over a preview. Never concatenate
      // alternative Gemini candidates or combine them with an asset list.
      if (Array.isArray(manifest) && manifest.length > limit) throw new LayerResultError('count');
      const reply = Array.isArray(manifest)
        ? nativeReply(manifest.map(item => imagePart(item, baseUrl, id))) : { candidates };
      const ordered = geminiLayerImages(reply, limit);
      if (pendingCountChanged && ordered.length) throw new LayerResultError('incomplete', 'changed_count');
      const total = expectedCount ?? pendingCount;
      if (ordered.length >= minimum && (total === undefined || ordered.length === total)) {
        for (const [index, item] of ordered.entries()) {
          images.push('url' in item ? item.url : item.b64_json);
          if (operation === 'split' && id && Array.isArray(manifest) && 'url' in item) {
            const urls = taskAssetFallbacks(manifest[index], item.url, baseUrl, id);
            if (urls.length) options.onAssetFallbacks?.(item.url, urls);
          }
        }
      } else if (ordered.length && (!id || !success.test(state) || Array.isArray(manifest))) {
        if (total === undefined) throw new LayerResultError('missing');
        throw new LayerResultError('incomplete', 'manifest_count');
      }
    }
    if (!images.length) {
      const status = field('status_url') ?? field('poll_url');
      const result = field('result_url');
      if (!id) throw new LayerResultError('missing');
      if (detailOnly || (stop && !(success.test(state) && stop === 'polling_paused'))
        || !(options.uselg || id.startsWith('imgtask_') || status || statusUrl || result)) {
        throw new LayerResultError('task_incomplete');
      }
      detailOnly = stop === 'polling_paused';
      if (status || !statusUrl) statusUrl = taskPath(status, baseUrl, id, false);
      if (result || !resultUrl) resultUrl = taskPath(result, baseUrl, id, true);
    }
    return {
      taskId: id, state, images, assets: [], statusUrl, resultUrl, stopPollingReason: stop,
      pollAfterMs: imagePollDelayMs({ poll_after_ms: field('poll_after_ms') ?? field('pollAfterMs') }),
      retryAfterMs: rows.map(imageRetryAfterMs).find(ms => ms !== undefined),
    };
  };
  const initial = summarize(raw);
  if (id) await options.onTaskId(id);
  const images = initial.images.length ? initial.images : await pollAcceptedImageTask({
    initial: raw, summarize: value => value === raw ? initial : summarize(value),
    read: options.read, deadline: options.deadline, acquire: async snapshot => snapshot.images,
    ...(options.wait ? { wait: options.wait } : {}),
  });
  return nativeReply(images.map(image => /^https:\/\//i.test(image)
    ? { fileData: { fileUri: image } } : { inlineData: { data: image } }));
}
