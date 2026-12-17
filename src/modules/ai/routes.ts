import { observeScan, perf } from '../../lib/performance-metrics.js';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { executeWalletMusicGeneration, getWalletMusicGenerationByRequest } from './music-service.js';
import { submitWalletImageOperation, getWalletImageOperation } from './image-operation-service.js';
import { imageOperationInputSchema } from './image-operation-protocol.js';
import { canvasLayerInput } from './layer-canvas-adapters.js';
import { getCanvasLayerRequest, submitCanvasLayerRequest } from './layer-canvas-service.js';
import { getLayerCatalog } from './layer-canvas-config.js';
import { CloudAiError, listWalletAgentModels } from './service.js';
import {
  executeWalletImageGeneration,
  executeWalletVideoGeneration,
  getWalletImageGenerationByRequest,
  recoverWalletImageGeneration,
  listWalletImageModels,
} from './image-service.js';
import { getVideoRequestByClientId, getVideoTaskForUser } from './video-task-service.js';
import { readdir, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { env } from '../../config/env.js';
import { getClientEngineAsset } from './client-assets.js';
import { storageService } from '../storage/service.js';
import { getImageReference } from './reference-store.js';
import { getProviderReference } from './provider-reference-store.js';
import { createReadStream } from 'node:fs';
import { isVideoResultKey } from './video-result-store.js';
import { isAudioResultKey } from './audio-result-store.js';
import { serveImageResultWithFallback } from './image-result-fallback.js';
import { agentToolChoiceSchema, createAiTaskSchema } from './task-schema.js';
import { ensureAiCatalogSeeded } from './catalog-seed.js';
import { getPublicAiCatalog, ModelCatalogError } from './model-catalog.js';
import { getPublicPriceList } from './public-price-list.js';
import { UsageModelBindingError } from './usage-model-binding.js';
import { AGENT_USAGE_CONTEXTS } from './usage-context.js';
import {
  ReferenceUploadError,
  getReferenceImageContent,
  issueReferenceUploadTicket,
  issueVideoReferenceUploadTicket,
  videoReferenceUploadInputSchema,
  recordLegacyReferenceUpload,
  referenceUploadInputSchema,
} from './reference-upload-service.js';
import {
  cancelUserAiTask,
  createAiTask,
  findUserAiTask,
  findTaskStreamStart,
  publicTaskSelect,
  publicTaskStatus,
  serializeAiTask,
} from './task-service.js';
import { parseTaskEventCursor, readTaskStreamPage } from './task-events.js';
import { TaskEventNotifications } from './task-event-notifications.js';
import { getModelContextCapacity } from './model-context.js';
import { reasoningEffortSchema } from './reasoning-effort.js';

const chatSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(128),
  messages: z.array(z.unknown()).min(1).max(200),
  tools: z.array(z.unknown()).max(100).optional(),
  toolChoice: agentToolChoiceSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  usageContext: z.enum(AGENT_USAGE_CONTEXTS).optional(),
}).strict();

const inspirationAnalysisSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(128).optional(),
  itemId: z.string().trim().min(1).max(256),
  imageSource: z.string().min(1).max(12_000_000),
  userTags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  userNotes: z.array(z.string().trim().min(1).max(2_000)).max(50).optional(),
  existingProfile: z.unknown().optional(),
}).strict();

const taskParamsSchema = z.object({ taskId: z.string().trim().min(1).max(128) }).strict();
const taskRequestParamsSchema = z.object({
  type: z.enum(['agent_chat', 'inspiration_analysis']),
  requestId: z.string().trim().min(8).max(128),
}).strict();

const optionalString = (max: number) => z.string().trim().max(max).nullish()
  .transform((value) => value ?? undefined);

const imageAspectRatioSchema = z.string().trim().min(3).max(20).superRefine((value, context) => {
  const normalized = value.replace(/×/g, 'x');
  const match = normalized.match(/^([1-9]\d{0,4})(:|x)([1-9]\d{0,4})$/i);
  if (!match) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Image aspect ratio must be a ratio or pixel dimension',
    });
    return;
  }
  if (match[2]?.toLowerCase() === 'x'
    && (Number(match[1]) > 8192 || Number(match[3]) > 8192)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Image pixel dimensions must not exceed 8192',
    });
  }
}).transform(value => value.replace(/×/g, 'x'));

const imageSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(128),
  clientPlatform: z.literal('tablet').optional(),
  provider: z.enum(['new-api', 'xais-chat', 'mikoto', 'bigmodel', 'uselg', 'openai-compatible', 'custom']).nullish()
    .transform((value) => value ?? undefined),
  providerChannelId: z.string().trim().min(1).max(128).nullish()
    .transform((value) => value ?? undefined),
  model: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(50_000),
  negativePrompt: optionalString(20_000),
  preserveReferenceIdentity: z.boolean().default(false),
  inputImages: z.array(z.string().min(1).max(12_000_000)).max(10).default([]),
  aspectRatio: imageAspectRatioSchema.default('1:1'),
  resolution: optionalString(20),
  quality: optionalString(32),
  outputFormat: z.enum(['jpg', 'jpeg', 'png', 'webp', 'gif']).default('jpg'),
  background: z.enum(['transparent']).nullish()
    .transform((value) => value ?? undefined),
  count: z.number().int().min(1).max(4).default(1),
}).strict();

const videoSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(128),
  provider: z.enum(['new-api', 'xais-chat', 'mikoto', 'minimax']).nullish()
    .transform((value) => value ?? undefined),
  providerChannelId: z.string().trim().min(1).max(128).nullish()
    .transform((value) => value ?? undefined),
  model: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(50_000),
  inputImages: z.array(z.string().min(1).max(12_000_000)).max(32).default([]),
  inputVideos: z.array(z.string().min(1).max(12_000_000)).max(10).default([]),
  inputAudios: z.array(z.string().min(1).max(12_000_000)).max(10).default([]),
  aspectRatio: z.string().trim().min(3).max(20).nullish().transform((value) => value ?? undefined),
  resolution: optionalString(20),
  duration: z.number().int().positive().max(600).nullish().transform((value) => value ?? undefined),
  inputMode: z.enum(['REF', 'FLF']).nullish().transform((value) => value ?? undefined),
  generateAudio: z.boolean().nullish().transform((value) => value ?? undefined),
  count: z.number().int().min(1).max(16).default(1),
}).strict();

const videoStatusSchema = z.object({
  provider: z.enum(['new-api', 'xais-chat', 'mikoto', 'minimax']).nullish()
    .transform((value) => value ?? undefined),
  providerChannelId: z.string().trim().min(1).max(128).nullish()
    .transform((value) => value ?? undefined),
  taskId: z.string().trim().min(1).max(256),
  clientRequestId: z.string().trim().min(8).max(128).nullish()
    .transform((value) => value ?? undefined),
}).strict();

const imageModelsQuerySchema = z.object({
  provider: z.enum(['new-api', 'xais-chat', 'mikoto', 'bigmodel', 'uselg', 'openai-compatible', 'custom']).nullish()
    .transform((value) => value ?? undefined),
}).strict();

const imageGenerationRequestParamsSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(128),
}).strict();
const imageOperationBodySchema = imageOperationInputSchema.omit({ userId: true });

const imageResultQuerySchema = z.object({
  redirect: z.enum(['0', '1']).optional(),
}).passthrough();

const MAX_LEGACY_REFERENCES = 13;
const referenceUploadSchema = z.object({
  images: z.array(z.object({
    filename: z.string().trim().min(1).max(255),
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z.string().min(1).max(16_000_000),
  }).strict()).min(1).max(MAX_LEGACY_REFERENCES),
}).strict();

let nextReferenceSweep = 0;
let sweepingReferences = false;

function scheduleReferenceSweep(directory: string) {
  if (sweepingReferences || Date.now() < nextReferenceSweep) return;
  sweepingReferences = true;
  nextReferenceSweep = Date.now() + 60_000;
  void pruneReferenceCache(directory).finally(() => { sweepingReferences = false; });
}

async function pruneReferenceCache(directory: string) {
  const expiresBefore = Date.now() - env.IMAGE_RESULT_TTL_MINUTES * 60_000;
  const started = performance.now();
  const entries = await readdir(directory).catch(() => [] as string[]);
  let fileCount = 0;
  for (const entry of entries) {
    const path = join(directory, entry);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    fileCount++;
    if (info.mtimeMs < expiresBefore) await unlink(path).catch(() => {});
  }
  observeScan('reference', started, fileCount);
}

export const normalizeImageRequestBody = (body: unknown) => imageSchema.parse(body);
export const normalizeVideoRequestBody = (body: unknown) => videoSchema.parse(body);

function knownError(reply: FastifyReply, error: unknown) {
  if (error instanceof UsageModelBindingError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  if (error instanceof ModelCatalogError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  if (error instanceof CloudAiError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  if (error instanceof ReferenceUploadError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  throw error;
}

export const aiRoutes: FastifyPluginAsync = async (app) => {
  const eventNotifications = new TaskEventNotifications(env.DATABASE_URL);
  app.addHook('onClose', async () => eventNotifications.close());
  app.get('/models/context', { preHandler: app.authenticateAccessToken, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const query = z.object({ model: z.string().trim().min(1).max(200).optional() }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request', message: '模型容量查询参数无效' });
    reply.header('Vary', 'X-Drawer-Model-Capabilities').header('Cache-Control', 'private, no-store');
    try { return await getModelContextCapacity(app.prisma, query.data.model, request.headers['x-drawer-model-capabilities'] === '1'); }
    catch (error) { return knownError(reply, error); }
  });
  app.get(
    '/catalog',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (_request, reply) => {
      try {
        await ensureAiCatalogSeeded(app.prisma);
        const catalog = await getPublicAiCatalog(app.prisma);
        return { ...catalog, canvasLayers: await getLayerCatalog(app.prisma) };
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );
  app.get(
    '/price-list',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      try {
        await ensureAiCatalogSeeded(app.prisma);
        return await getPublicPriceList(app.prisma);
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );
  app.post(
    '/tasks',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 40, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = createAiTaskSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '异步任务请求格式无效' });
      }
      try {
        const { task } = await createAiTask(app.prisma, request.user.sub, parsed.data);
        return reply.code(202).send({ taskId: task.id, status: publicTaskStatus(task.status), protocolVersion: task.protocolVersion });
      } catch (error) { return knownError(reply, error); }
    },
  );

  app.get(
    '/tasks/by-request/:type/:requestId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const parsed = taskRequestParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '任务查询参数无效' });
      }
      const task = await app.prisma.aiTask.findFirst({
        select: publicTaskSelect,
        where: {
          userId: request.user.sub,
          requestId: parsed.data.requestId,
          type: parsed.data.type === 'agent_chat' ? 'AGENT_CHAT' : 'INSPIRATION_ANALYSIS',
        },
      });
      if (!task) return reply.code(404).send({ error: 'not_found', message: '任务不存在或已过期' });
      return serializeAiTask(task);
    },
  );

  app.get(
    '/tasks/:taskId/events',
    { preHandler: app.authenticateAccessToken, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = taskParamsSchema.safeParse(request.params);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: 'Invalid task ID' });
      const taskId = parsed.data.taskId;
      perf.sseStartQueries++;
      const initial = await findTaskStreamStart(app.prisma, request.user.sub, taskId);
      if (!initial) return reply.code(404).send({ error: 'not_found', message: '任务不存在或已过期' });
      if (initial.protocolVersion !== 2) return reply.code(409).send({ error: 'event_stream_unavailable', message: 'Use the task snapshot for protocol v1' });
      let cursor: bigint;
      try { cursor = parseTaskEventCursor(taskId, request.headers['last-event-id']); }
      catch { return reply.code(400).send({ error: 'invalid_event_cursor', message: 'Invalid event cursor for this task' }); }
      if (initial.archivedAt || cursor < initial.eventFloorSequence) return reply.code(410).send({
        error: 'event_cursor_expired', message: 'Task event retention window has expired', endpointRef: `/v1/ai/tasks/${taskId}`,
      });
      if (cursor > initial.lastEventSequence) return reply.code(409).send({ error: 'event_cursor_ahead', message: 'Cursor is ahead of the durable event log' });
      let subscription;
      try { subscription = eventNotifications.subscribe(taskId); }
      catch { return reply.code(503).send({ error: 'event_stream_busy', message: 'Reconnect with the same cursor shortly' }); }
      reply.hijack();
      for (const [key, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(key, value);
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'private, no-store, no-transform', 'x-accel-buffering': 'no' });
      let closed = false;
      const onClose = () => { closed = true; subscription.close(); };
      reply.raw.once('close', onClose);
      const started = Date.now();
      let heartbeatAt = 0;
      const write = async (value: string) => {
        if (closed || reply.raw.destroyed) return;
        if (reply.raw.write(value)) return;
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); reply.raw.off('drain', finish); reply.raw.off('close', finish); resolve(); };
          const timer = setTimeout(() => { closed = true; reply.raw.destroy(); finish(); }, 10_000);
          reply.raw.once('drain', finish);
          reply.raw.once('close', finish);
        });
      };
      try {
        // Periodically finish the subscription; reconnecting never cancels or resubmits model work.
        while (!closed && Date.now() - started < 60_000) {
          perf.sseStatusQueries++;
          const page = await readTaskStreamPage(app.prisma, request.user.sub, taskId, cursor);
          if (!page) break;
          for (const event of page.events) {
            await write(`id: ${taskId}:${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            cursor = BigInt(event.sequence);
            if (closed) break;
          }
          if (closed) break;
          // Drain a known backlog without waiting. Never spin on an empty
          // page, even if an inconsistent historical row reports more events.
          if (cursor < page.lastEventSequence && page.events.length) continue;
          if (cursor >= page.lastEventSequence && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(page.status)) break;
          if (Date.now() - heartbeatAt > 15_000) {
            await write(': heartbeat\n\n');
            heartbeatAt = Date.now();
          }
          await subscription.wait(cursor < page.lastEventSequence ? cursor : page.lastEventSequence);
        }
      } catch (error) {
        // The durable cursor remains valid after transient DB/socket errors.
        request.log.warn({ err: error, taskId }, 'Task event subscription closed');
      } finally {
        reply.raw.off('close', onClose);
        subscription.close();
        if (!reply.raw.destroyed) reply.raw.end();
      }
    },
  );

  app.get(
    '/tasks/:taskId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const parsed = taskParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '任务 ID 无效' });
      }
      const task = await findUserAiTask(app.prisma, request.user.sub, parsed.data.taskId);
      if (!task) return reply.code(404).send({ error: 'not_found', message: '任务不存在或已过期' });
      return serializeAiTask(task);
    },
  );

  app.delete(
    '/tasks/:taskId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const parsed = taskParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '任务 ID 无效' });
      }
      const task = await cancelUserAiTask(app.prisma, request.user.sub, parsed.data.taskId);
      if (!task) return reply.code(404).send({ error: 'not_found', message: '任务不存在或已过期' });
      return serializeAiTask(task);
    },
  );

  app.get(
    '/models',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (_request, reply) => {
      try {
        return await listWalletAgentModels(app.prisma);
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );

  app.get(
    '/client-assets/:asset',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const rawAsset = (request.params as { asset?: unknown }).asset;
      const asset = getClientEngineAsset(typeof rawAsset === 'string' ? rawAsset.trim() : '');
      if (!asset) {
        return reply.code(404).send({ error: 'not_found', message: 'Client asset not found' });
      }
      try {
        if (!await storageService.exists(asset.objectName)) {
          return reply.code(404).send({ error: 'not_found', message: 'Client asset is not available' });
        }
        const url = storageService.getDownloadUrl(asset.objectName);
        return reply
          .header('Cache-Control', 'public, max-age=300')
          .header('X-Asset-SHA256', asset.sha256)
          .header('X-Asset-Size', String(asset.size))
          .redirect(url);
      } catch (error) {
        request.log.error(
          { asset: asset.name, errorName: error instanceof Error ? error.name : 'unknown' },
          'client asset signing failed',
        );
        return reply.code(503).send({
          error: 'oss_signing_failed',
          message: 'Client asset temporary URL could not be created',
        });
      }
    },
  );

  app.get(
    '/image-results/:key',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const query = imageResultQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid_request', message: 'Invalid image result query' });
      }
      const rawKey = (request.params as { key?: unknown }).key;
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      return serveImageResultWithFallback(key, query.data.redirect, reply);
    },
  );

  app.get(
    '/provider-references/:key',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const rawKey = (request.params as { key?: unknown }).key;
      const reference = typeof rawKey === 'string' ? await getProviderReference(rawKey) : null;
      if (!reference) return reply.code(404).send({ error: 'not_found', message: 'Reference image not found or expired' });
      return reply
        .header('content-type', reference.mime)
        .header('content-length', String(reference.size))
        .header('cache-control', 'no-store')
        .header('cross-origin-resource-policy', 'cross-origin')
        .header('x-content-type-options', 'nosniff')
        .send(createReadStream(reference.path));
    },
  );

  app.get('/audio-results/:key', { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (request, reply) => {
    const query = z.object({ redirect: z.enum(['0', '1']).optional(), download: z.enum(['0', '1']).optional() }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });
    const key = (request.params as { key: string }).key;
    if (!isAudioResultKey(key)) return reply.code(404).send({ error: 'not_found' });
    try {
      const objectKey = `generated-audios/${key}`;
      if (!await storageService.exists(objectKey)) return reply.code(404).send({ error: 'not_found' });
      const url = storageService.getDownloadUrl(objectKey, query.data.download === '1' ? { download: true, filename: `music.${key.split('.').pop()}` } : undefined);
      reply.header('cache-control', 'no-store').header('cross-origin-resource-policy', 'cross-origin');
      if (query.data.redirect === '0') return { url, expiresAt: Date.now() + env.STORAGE_SIGNED_URL_EXPIRES_SECONDS * 1_000 };
      // COS serves byte ranges directly. The stable API address signs anew on every visit.
      return reply.redirect(url);
    } catch {
      return reply.code(503).send({ error: 'audio_storage_unavailable', message: 'Audio result is temporarily unavailable' });
    }
  });

  app.get(
    '/video-results/:key',
    { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const query = imageResultQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid_request', message: 'Invalid video result query' });
      }
      const rawKey = (request.params as { key?: unknown }).key;
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!isVideoResultKey(key)) {
        return reply.code(404).send({ error: 'not_found', message: 'Video result not found or expired' });
      }
      const objectName = `generated-videos/${key}`;
      try {
        if (!await storageService.exists(objectName)) {
          return reply.code(404).send({ error: 'not_found', message: 'Video result not found or expired' });
        }
        const url = storageService.getDownloadUrl(objectName);
        if (query.data.redirect === '0') {
          return { url, expiresAt: Date.now() + env.STORAGE_SIGNED_URL_EXPIRES_SECONDS * 1_000 };
        }
        return reply.redirect(url);
      } catch (error) {
        request.log.error({ key, errorName: error instanceof Error ? error.name : 'unknown' }, 'video OSS result signing failed');
        return reply.code(503).send({
          error: 'oss_signing_failed',
          message: 'Generated video temporary URL could not be created',
        });
      }
    },
  );

  app.post(
    '/reference-images/upload-ticket',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = referenceUploadInputSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: 'Reference image upload ticket is invalid' });
      }
      try {
        return await issueReferenceUploadTicket(app.prisma, request.user.sub, parsed.data);
      } catch (error) {
        if (error instanceof ReferenceUploadError) {
          return reply.code(error.statusCode).send({ error: error.code, message: error.message });
        }
        request.log.error({ err: error }, 'reference image upload ticket failed');
        return reply.code(503).send({ error: 'image_delivery_unavailable', message: 'Reference image upload is temporarily unavailable' });
      }
    },
  );

  app.get(
    '/reference-images/content/:filename',
    { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const rawFilename = (request.params as { filename?: unknown }).filename;
      const filename = typeof rawFilename === 'string' ? rawFilename.trim() : '';
      try {
        const image = await getReferenceImageContent(app.prisma, filename);
        return reply
          .header('content-type', image.contentType)
          .header('content-length', String(image.contentLength))
          .header('cache-control', 'public, max-age=120, immutable')
          .header('cross-origin-resource-policy', 'cross-origin')
          .header('x-content-type-options', 'nosniff')
          .send(image.response.stream);
      } catch (error) {
        if (error instanceof ReferenceUploadError) {
          return reply.code(error.statusCode).send({ error: error.code, message: error.message });
        }
        request.log.error({ err: error }, 'reference image proxy failed');
        return reply.code(503).send({
          error: 'image_delivery_unavailable',
          message: 'Reference image is temporarily unavailable',
        });
      }
    },
  );

  app.post(
    '/reference-images',
    {
      preHandler: app.authenticateAccessToken,
      bodyLimit: 64 * 1024 * 1024,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = referenceUploadSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: 'Reference image upload is invalid' });
      }
      const cacheDir = join(env.IMAGE_RESULT_STORE_DIR, 'reference-images');
      scheduleReferenceSweep(cacheDir);
      const shareId = randomUUID();
      const names: string[] = [];
      const urls: string[] = [];
      try {
        for (const [index, image] of parsed.data.images.entries()) {
          const bytes = Buffer.from(image.data, 'base64');
          if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
            throw new Error('reference image exceeds the size limit');
          }
          const extension = image.mime === 'image/jpeg' ? 'jpg' : image.mime.slice('image/'.length);
          const filename = `${shareId}-${index}.${extension}`;
          // Both storage providers accept the decoded bytes directly. The
          // local directory is now used only to age out pre-upgrade files.
          const name = await storageService.uploadMedia({
            namespace: 'reference-images',
            filename,
            source: bytes,
            mime: image.mime,
          });
          names.push(name);
          const url = storageService.getDownloadUrl(name);
          await storageService.verifyImageUrl(name, url);
          const referenceUploadDelegate = (app.prisma as typeof app.prisma & { referenceUpload?: unknown }).referenceUpload;
          if (referenceUploadDelegate) {
            await recordLegacyReferenceUpload(app.prisma, request.user.sub, name, image.mime, bytes.byteLength);
          }
          urls.push(url);
        }
        return { shareId, urls };
      } catch (error) {
        await Promise.all(names.map(name => storageService.delete(name).catch(() => false)));
        request.log.error({ err: error }, 'OSS reference image upload failed');
        return reply.code(503).send({ error: 'image_delivery_unavailable', message: 'Reference image upload is temporarily unavailable' });
      }
    },
  );

  app.delete(
    '/reference-images/:shareId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const rawShareId = (request.params as { shareId?: unknown }).shareId;
      const shareId = typeof rawShareId === 'string' ? rawShareId : '';
      if (!z.string().uuid().safeParse(shareId).success) return reply.code(204).send();
      // Match only the legacy numbered object keys. The exact keys use the
      // unique index and also survive restarts and late DELETE after expiry.
      const keys = Array.from({ length: MAX_LEGACY_REFERENCES }, (_, i) =>
        ['png', 'jpg', 'webp', 'gif'].map(ext => 'reference-images/' + shareId + '-' + i + '.' + ext)).flat();
      const owned = await app.prisma.referenceUpload.findMany({
        where: { userId: request.user.sub, status: 'UPLOADED', objectKey: { in: keys } },
        select: { objectKey: true },
      });
      await Promise.all(owned.map(({ objectKey }) => storageService.delete(objectKey).catch(() => false)));
      return reply.code(204).send();
    },
  );

  app.get(
    '/references/:key',
    { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const rawKey = (request.params as { key?: unknown }).key;
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!/^[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/.test(key)) {
        return reply.code(404).send({ error: 'not_found', message: 'Image reference not found' });
      }
      const reference = getImageReference(key);
      if (!reference) {
        return reply.code(404).send({ error: 'not_found', message: 'Image reference expired' });
      }
      return reply
        .header('content-type', reference.mime)
        .header('content-length', String(reference.bytes.byteLength))
        .header('cache-control', 'public, max-age=900, immutable')
        .header('x-content-type-options', 'nosniff')
        .send(reference.bytes);
    },
  );

  app.get(
    '/images/models',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = imageModelsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '生图模型请求格式无效' });
      }
      try {
        return await listWalletImageModels(app.prisma);
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );

  app.post(
    '/inspirations/analyze',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = inspirationAnalysisSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '灵感自动分析请求格式无效' });
      }
      const { clientRequestId, ...payload } = parsed.data;
      const { task } = await createAiTask(app.prisma, request.user.sub, {
        type: 'inspiration_analysis',
        requestId: clientRequestId ?? `inspiration-${request.id}`,
        payload,
      });
      return reply.code(202).send({ taskId: task.id, status: publicTaskStatus(task.status) });
    },
  );

  app.post(
    '/chat/completions',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = chatSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: 'Agent 请求格式无效' });
      }
      const { clientRequestId, ...payload } = parsed.data;
      const { task } = await createAiTask(app.prisma, request.user.sub, {
        type: 'agent_chat',
        requestId: clientRequestId,
        payload,
      });
      return reply.code(202).send({ taskId: task.id, status: publicTaskStatus(task.status) });
    },
  );

  app.post('/music/generations', { preHandler: app.authenticateAccessToken, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = z.object({ clientRequestId: z.string().trim().min(1).max(128), model: z.string().trim().min(1).max(160), prompt: z.string().trim().min(1).max(32000) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    try { return await executeWalletMusicGeneration(app.prisma, { userId: request.user.sub, ...parsed.data }); } catch (error) { return knownError(reply, error); }
  });

  app.get('/music/generations/by-request/:requestId', { preHandler: app.authenticateAccessToken, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = z.object({ requestId: z.string().trim().min(1).max(128) }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    try { return await getWalletMusicGenerationByRequest(app.prisma, request.user.sub, parsed.data.requestId); } catch (error) { return knownError(reply, error); }
  });

  app.post(
    '/images/generations',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = imageSchema.safeParse(request.body);
      if (!parsed.success) {
        if (parsed.error.issues.some(issue => issue.path[0] === 'inputImages' && issue.code === 'too_big' && issue.maximum === 10)) {
          return reply.code(400).send({ error: 'invalid_request', message: 'Image requests accept at most 10 reference images; the selected route may allow fewer' });
        }
        return reply.code(400).send({ error: 'invalid_request', message: '生图请求格式无效' });
      }
      try {
        return await executeWalletImageGeneration(app.prisma, {
          userId: request.user.sub,
          ...parsed.data,
        });
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );

  app.get(
    '/images/generations/by-request/:clientRequestId',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = imageGenerationRequestParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', message: '生图请求 ID 无效' });
      }
      const result = await getWalletImageGenerationByRequest(
        app.prisma,
        request.user.sub,
        parsed.data.clientRequestId,
      );
      if (!result) {
        return reply.code(404).send({ error: 'image_request_not_found', message: '没有找到对应的生图任务' });
      }
      return result;
    },
  );

  app.post('/images/generations/by-request/:clientRequestId/recover', {
    preHandler: app.authenticateAccessToken,
    config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = imageGenerationRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '生图请求 ID 无效' });
    try { return await recoverWalletImageGeneration(app.prisma, request.user.sub, parsed.data.clientRequestId); }
    catch (error) { return knownError(reply, error); }
  });

  app.post('/images/operations', {
    onRequest: app.authenticateAccessToken,
    bodyLimit: 150 * 1024 * 1024,
    config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = imageOperationBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '图片操作请求格式无效' });
    try {
      const result = await submitWalletImageOperation(app.prisma, { ...parsed.data, userId: request.user.sub });
      return reply.code(['success', 'failed', 'canceled', 'client_disconnected'].includes(result.status) ? 200 : 202).send(result);
    } catch (error) { return knownError(reply, error); }
  });

  app.post('/canvas-layers', {
    onRequest: app.authenticateAccessToken,
    bodyLimit: 30 * 1024 * 1024,
    config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = canvasLayerInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '画布图层请求格式无效' });
    try {
      const result = await submitCanvasLayerRequest(app.prisma, request.user.sub, parsed.data);
      return reply.code(result?.status === 'processing' ? 202 : 200).send(result);
    } catch (error) { return knownError(reply, error); }
  });

  app.get('/canvas-layers/by-request/:clientRequestId', {
    preHandler: app.authenticateAccessToken,
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = imageGenerationRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '请求 ID 无效' });
    return await getCanvasLayerRequest(app.prisma, request.user.sub, parsed.data.clientRequestId)
      ?? reply.code(404).send({ error: 'layer_request_not_found', message: '找不到画布图层请求' });
  });

  app.get('/images/operations/by-request/:clientRequestId', {
    preHandler: app.authenticateAccessToken,
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = imageGenerationRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '图片操作请求 ID 无效' });
    try {
      const result = await getWalletImageOperation(app.prisma, request.user.sub, parsed.data.clientRequestId, { refresh: true });
      return result ?? reply.code(404).send({ error: 'image_operation_not_found', message: '没有找到对应的图片操作任务' });
    } catch (error) { return knownError(reply, error); }
  });

  app.post('/images/operations/by-request/:clientRequestId/refresh', {
    preHandler: app.authenticateAccessToken,
    config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = imageGenerationRequestParamsSchema.safeParse(request.params);
    if (!parsed.success || request.body !== undefined && request.body !== null
      && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) {
      return reply.code(400).send({ error: 'invalid_request', message: '刷新操作仅接受原请求编号' });
    }
    try {
      const result = await getWalletImageOperation(app.prisma, request.user.sub, parsed.data.clientRequestId, { refresh: true });
      return result ?? reply.code(404).send({ error: 'image_operation_not_found', message: '没有找到对应的图片操作任务' });
    } catch (error) { return knownError(reply, error); }
  });

  app.post(
    '/videos/reference-upload-ticket',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 32, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = videoReferenceUploadInputSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '视频参考素材上传参数无效' });
      try {
        return await issueVideoReferenceUploadTicket(app.prisma, request.user.sub, parsed.data);
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );

  app.post(
    '/videos',
    {
      preHandler: app.authenticateAccessToken,
      config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = videoSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '视频请求格式无效' });
      try {
        return await executeWalletVideoGeneration(app.prisma, { userId: request.user.sub, ...parsed.data });
      } catch (error) {
        return knownError(reply, error);
      }
    },
  );

  app.get(
    '/videos/by-request/:clientRequestId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const { clientRequestId } = request.params as { clientRequestId: string };
      const parsed = videoSchema.shape.clientRequestId.safeParse(clientRequestId);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '视频请求 ID 无效' });
      const result = await getVideoRequestByClientId(app.prisma, request.user.sub, parsed.data);
      reply.header('cache-control', 'private, no-store');
      return result ?? reply.code(404).send({ error: 'video_request_not_found', message: '没有找到该视频请求' });
    },
  );

  app.get(
    '/videos/:taskId',
    { preHandler: app.authenticateAccessToken },
    async (request, reply) => {
      const parsed = videoStatusSchema.safeParse({
        ...(request.query as Record<string, unknown>),
        taskId: (request.params as { taskId?: unknown }).taskId,
      });
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: '视频任务 ID 无效' });
      const result = await getVideoTaskForUser(app.prisma, { userId: request.user.sub, ...parsed.data });
      reply.header('cache-control', 'private, no-store');
      return result ?? reply.code(404).send({ error: 'video_task_not_found', message: '没有找到该视频任务' });
    },
  );

};
