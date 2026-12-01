import Fastify from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { aiModelAdminRoutes } from '../src/modules/ai/model-admin-routes.js';
import { genericAsyncVideoAdapter } from '../src/modules/ai/video-adapters/generic-async-video.js';
import { mikotoVideoAdapter, validateMikotoVideoConfig } from '../src/modules/ai/video-adapters/mikoto-video.js';
import { getVideoAdapter } from '../src/modules/ai/video-adapters/registry.js';
import { normalizeManagedVideoRequest } from '../src/modules/ai/video-request.js';
import { selectManagedVideoRoutes, type VideoRouteCandidate } from '../src/modules/ai/video-routing.js';
import { buildFailureDiagnostic } from '../src/modules/ai/failure-diagnostic.js';

vi.mock('../src/modules/ai/catalog-seed.js', () => ({ ensureAiCatalogSeeded: vi.fn(async () => {}) }));

const provider = {
  id: 'mikoto-channel', name: 'Mikoto video group', status: 'ACTIVE', baseUrl: 'https://8.8.8.8',
  encryptedSecrets: encryptProviderSecrets({ apiKey: 'channel-video-key', headers: { 'X-Group-ID': 'video-group' } }),
};
const route: VideoRouteCandidate = {
  id: 'mikoto-route', canonicalModelId: 'video-model', channelId: provider.id,
  upstreamModelId: 'seedance-2.0-933', adapterKey: 'MIKOTO_VIDEO', adapterConfig: null,
  enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY', priority: 100, channel: provider,
};
const context = { route, provider };
const request = {
  canonicalModelKey: 'configured-seedance', prompt: 'use the references in order', duration: 5,
  resolution: '720p', aspectRatio: '16:9', inputMode: 'REF' as const, count: 1,
  inputImages: ['https://files.example/person.jpg', 'https://files.example/scene.jpg'],
  inputVideos: ['https://files.example/motion.mp4'], inputAudios: ['https://files.example/beat.mp3'],
};
const taskId = 'vid_00000000-0000-4000-8000-000000000001';

afterEach(() => vi.unstubAllGlobals());

describe('Mikoto video group adapter', () => {
  it.each([true, false, undefined])('uses the documented fields and preserves generateAudio=%s', async (generateAudio) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe('https://8.8.8.8/v1/videos/generations');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer channel-video-key');
      expect(headers.get('x-group-id')).toBe('video-group');
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'seedance-2.0-933', prompt: request.prompt, duration: 5, ratio: '16:9', resolution: '720p',
        images: request.inputImages, videos: request.inputVideos, audios: request.inputAudios,
        ...(generateAudio !== undefined ? { generate_audio: generateAudio } : {}),
      });
      return Response.json({ code: 200, id: 'other-upstream-id', task_id: taskId, data: { status: 'queued' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(mikotoVideoAdapter.submit(context, { ...request, generateAudio }, 0, 'stable-key'))
      .resolves.toMatchObject({ upstreamTaskId: taskId, pollAfterMs: 5_000 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([15, 29, 30])('submits all %i Seedance 2.5 reference URLs in order', async count => {
    const inputImages = Array.from({ length: count }, (_, i) => `https://files.example/${i}.jpg?sign=a%2Fb&expires=1000`);
    const received = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      received(JSON.parse(String(init?.body)));
      return Response.json({ task_id: taskId });
    }));
    await mikotoVideoAdapter.submit({ ...context, route: { ...route, upstreamModelId: 'seedance-2.5' } },
      { ...request, inputImages, inputVideos: [], inputAudios: [] }, 0, 'stable-key');
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ model: 'seedance-2.5', images: inputImages }));
  });

  it('uses the model duration default and keeps explicit audio settings through normalization', () => {
    const normalized = normalizeManagedVideoRequest({ ...request, model: 'configured-seedance', duration: undefined, generateAudio: false },
      'configured-seedance', { supportedDurations: [5], maxReferenceImages: 9,
        maxReferenceVideos: 3, maxReferenceAudios: 3 });
    expect(normalized.generateAudio).toBe(false);
    expect(normalized.duration).toBe(5);
    expect(getVideoAdapter('MIKOTO_VIDEO')).toBe(mikotoVideoAdapter);
    expect(mikotoVideoAdapter.canHandleRequest(context, { ...request, duration: undefined })).toBe(false);
    expect(genericAsyncVideoAdapter.canHandleRequest(context, { ...request, generateAudio: true })).toBe(false);
    expect(getVideoAdapter('LEGACY_VIDEO')?.canHandleRequest(context, { ...request, generateAudio: false })).toBe(false);
  });

  it.each([
    ['queued', 'processing'], ['in_progress', 'processing'], ['completed', 'completed'], ['failed', 'failed'],
  ])('uses nested data.status=%s, ignoring the envelope status', async (status, state) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe(`https://8.8.8.8/v1/videos/${taskId}`);
      expect(new Headers(init?.headers).get('x-group-id')).toBe('video-group');
      return Response.json({ code: 200, status: 'failed', data: { status, result: { video_url: 'https://1.1.1.1/video.mp4' } } });
    }));
    await expect(mikotoVideoAdapter.poll(context, taskId)).resolves.toMatchObject({ state, pollAfterMs: 5_000 });
  });

  it('continues polling the original task if a completed response has no download URL yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 200, data: { status: 'completed' } })));
    await expect(mikotoVideoAdapter.poll(context, taskId)).resolves.toMatchObject({ state: 'processing' });
  });

  it.each([
    [{ error: 'Unsupported video request field n; prompt=private-words https://private.test/?sign=private-sign' }, 'PROVIDER_INVALID_REQUEST'],
    [{ error: { code: 'content_policy_violation', message: 'private-words' } }, 'PROVIDER_CONTENT_REJECTED'],
    [{ failure_reason: 'insufficient balance private-words' }, 'PROVIDER_QUOTA_EXCEEDED'],
    [{ message: '参考素材读取超时，请检查链接是否可公网访问，或重新上传后重试 private-words' }, 'VIDEO_REFERENCE_READ_TIMEOUT'],
    [{ message: 'task timed out private-words' }, 'PROVIDER_TIMEOUT'],
    [{ error: { code: 'invalid_api_key', message: 'private-words' } }, 'PROVIDER_AUTH_FAILED'],
    [{}, 'VIDEO_UPSTREAM_FAILED'],
  ])('classifies a failed HTTP 200 task without discarding its nested reason: %s', async (failure, code) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 200, data: { id: taskId, status: 'failed', ...failure } })));
    const result = await mikotoVideoAdapter.poll(context, taskId);
    expect(result.state).toBe('failed');
    const diagnostic = buildFailureDiagnostic(result.error, { stage: 'video_task', resolution: '720p' });
    expect(diagnostic).toMatchObject({ code, httpStatus: null, resolution: '720p', stage: 'video_task' });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private-words|private-sign|private\.test|upstreamPayload/);
    if (code === 'PROVIDER_INVALID_REQUEST') expect(diagnostic.detail).toBe('The upstream provider rejected a model parameter or output setting.');
  });

  it('preserves the upstream preparation stage when no cause was confirmed', () => {
    const error = Object.assign(new Error('Video task failed: failed'), {
      payload: { input_preparation: { stage: 'submitted', total: 15, ready: 15, failed: 0 }, error: '请求处理发生异常' },
    });
    expect(buildFailureDiagnostic(error, { stage: 'video_task' })).toMatchObject({
      code: 'VIDEO_UPSTREAM_FAILED', detail: '渠道记录全部参考素材已就绪，视频任务随后失败，具体原因未确认。',
    });
  });

  it('classifies an HTTP rejection from its error body without persisting a raw upstream message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: {
      code: 'content_policy_violation', message: 'private-prompt and sk-private-key',
    } }, { status: 400 })));
    let failure: unknown;
    try { await mikotoVideoAdapter.submit(context, request, 0, 'key'); }
    catch (error) { failure = error; }
    const diagnostic = buildFailureDiagnostic(failure, { stage: 'video_submit' });
    expect(diagnostic).toMatchObject({ code: 'PROVIDER_CONTENT_REJECTED', httpStatus: 400 });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private-prompt|sk-private-key/);
  });

  it.each(['data:image/png;base64,eA==', 'blob:reference', 'C:\\reference.png', 'https://key:secret@files.example/image.jpg'])
    ('rejects invalid reference sources before dispatch: %s', async (source) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await expect(mikotoVideoAdapter.submit(context, { ...request, inputImages: [source] }, 0, 'key'))
        .rejects.toMatchObject({ status: 422, deliveryState: 'not-accepted' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it.each([429, 502, 503, 504])('keeps HTTP %s recoverable and honors Retry-After', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('retry later', { status, headers: { 'retry-after': '10' } })));
    await expect(mikotoVideoAdapter.poll(context, taskId))
      .resolves.toMatchObject({ state: 'processing', pollAfterMs: 10_000 });
  });

  it.each(['https://1.1.1.1/video.mp4?sign=abc%2Fdef&expires=123', 'https://8.8.8.8/video.mp4?sign=abc'])
    ('keeps the signed URL intact without forwarding any API credentials: %s', async (source) => {
      await expect(mikotoVideoAdapter.fetchContent(context, taskId, {
        state: 'completed', upstreamStatus: 'completed', upstreamPayload: { data: { result: { video_url: source } } },
      })).resolves.toEqual({ source });
    });

  it.each(['data:video/mp4;base64,eA==', 'file:///C:/video.mp4', 'https://user:password@1.1.1.1/video.mp4'])
    ('rejects a non-public or credential-bearing URL: %s', async (source) => {
      await expect(mikotoVideoAdapter.fetchContent(context, taskId, {
        state: 'completed', upstreamStatus: 'completed', upstreamPayload: { data: { result: { video_url: source } } },
      })).rejects.toThrow();
    });

  it('honors per-model reference limits instead of inferring capabilities from the adapter name', () => {
    const base = { ...request, inputVideos: [], inputAudios: [] };
    const candidates = [{ ...route, capabilitiesOverride: { maxReferenceImages: 9, maxReferenceVideos: 0, maxReferenceAudios: 3 } }];
    expect(selectManagedVideoRoutes(candidates, 'video-model', {}, base)).toHaveLength(1);
    expect(selectManagedVideoRoutes(candidates, 'video-model', {}, request)).toHaveLength(0);
  });

  it('supports a configurable audio default while an explicit false takes priority', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).generate_audio).toBe(false);
      return Response.json({ task_id: taskId });
    }));
    await mikotoVideoAdapter.submit({ ...context, route: { ...route, adapterConfig: { defaultGenerateAudio: true } } },
      { ...request, generateAudio: false }, 0, 'key');
  });

  it.each([{}, undefined])('applies the Mikoto preset without inheriting old Generic config: %s', async (adapterConfig) => {
    const savedRoute = { ...route, updatedAt: new Date(), adapterKey: 'GENERIC_ASYNC_VIDEO', canonicalModel: { modality: 'video' },
      adapterConfig: { taskIdPath: 'id', statusPath: 'status', requiresVideoAvailable: true } };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const transaction = { aiModelRoute: {
      findUnique: vi.fn(async () => savedRoute), updateMany, findUniqueOrThrow: vi.fn(async () => savedRoute),
    } };
    const app = Fastify();
    app.decorate('prisma', { $transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction) } as unknown as PrismaClient);
    await app.register(aiModelAdminRoutes, { prefix: '/v1/admin/ai-models' });
    try {
      const response = await app.inject({ method: 'PATCH', url: `/v1/admin/ai-models/routes/${route.id}`,
        payload: { adapterKey: 'MIKOTO_VIDEO', ...(adapterConfig !== undefined ? { adapterConfig } : {}) } });
      expect(response.statusCode, response.body).toBe(200);
      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: {
        adapterKey: 'MIKOTO_VIDEO', adapterConfig: validateMikotoVideoConfig({}),
      } }));
    } finally { await app.close(); }
  });
});
