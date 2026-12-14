import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { isolatedPg17 } from './isolated-pg17.js';
import { aiRoutes } from '../src/modules/ai/routes.js';
import { storageService } from '../src/modules/storage/service.js';

it.skipIf(!process.env.PERF_POSTGRES_URL)('only the owner can delete a legacy upload from a fresh API instance after expiry', async () => {
  const db = await isolatedPg17();
  const appFor = async (sub: string) => {
    const app = Fastify();
    app.decorate('prisma', db.prisma);
    app.decorate('authenticateAccessToken', async (request: { user?: unknown }) => { request.user = { sub }; });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    return app;
  };
  const put = vi.spyOn(storageService, 'uploadMedia').mockImplementation(async input =>
    storageService.createObjectKey(input.namespace, input.filename));
  const remove = vi.spyOn(storageService, 'delete').mockResolvedValue(true);
  vi.spyOn(storageService, 'verifyImageUrl').mockResolvedValue(undefined);
  vi.spyOn(storageService, 'getDownloadUrl').mockImplementation(key => 'https://cdn.example.test/' + key);
  try {
    await db.prisma.user.createMany({ data: [{ id: 'owner' }, { id: 'other' }] });
    const author = await appFor('owner');
    const images = Array.from({ length: 13 }, (_, i) => ({
      filename: 'ref.png', data: Buffer.from([i]).toString('base64'),
      mime: ['image/png', 'image/webp', 'image/jpeg', 'image/gif'][i % 4],
    }));
    const response = await author.inject({ method: 'POST', url: '/v1/ai/reference-images', payload: { images } });
    await author.close();
    expect(response.statusCode).toBe(200);
    const { shareId, urls } = response.json();
    expect(urls).toHaveLength(13);
    expect(put.mock.calls.map(([input]) => input.source)).toEqual(images.map(i => Buffer.from(i.data, 'base64')));
    await db.prisma.referenceUpload.updateMany({ data: { expiresAt: new Date(0) } });
    const path = '/v1/ai/reference-images/' + shareId;
    const foreign = await appFor('other');
    expect((await foreign.inject({ method: 'DELETE', url: path })).statusCode).toBe(204);
    await foreign.close();
    expect(remove).not.toHaveBeenCalled();
    const fresh = await appFor('owner');
    expect((await fresh.inject({ method: 'DELETE', url: path + 'x' })).statusCode).toBe(204);
    expect(remove).not.toHaveBeenCalled();
    expect((await fresh.inject({ method: 'DELETE', url: path })).statusCode).toBe(204);
    expect(remove.mock.calls.map(([key]) => key).sort()).toEqual(urls.map((url: string) => new URL(url).pathname.slice(1)).sort());
    await fresh.close();
  } finally {
    await db.close();
  }
}, 30000);
