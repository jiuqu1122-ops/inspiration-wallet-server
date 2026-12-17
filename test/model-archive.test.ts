import type { PrismaClient } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminRoutes } from '../src/modules/admin/routes.js';
import { getPublicAiCatalog, resolveCatalogModel } from '../src/modules/ai/model-catalog.js';

vi.mock('../src/modules/ai/catalog-seed.js', () => ({ ensureAiCatalogSeeded: vi.fn() }));

const base = '/v1/admin/ai-models';
const key = 'test-model';
const url = `${base}/${key}`;
const headers = { 'x-test-admin': 'authorized' };
const initial = '2026-12-11T00:00:00.000Z';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

async function fixture() {
  const model = {
    id: 'model-id', canonicalModelKey: key, displayName: 'Test model', modality: 'chat',
    status: 'PUBLISHED', enabled: true, visible: true, updatedAt: new Date(initial),
    _count: { usageBindings: 0, priceVersions: 3, requests: 32, billingSettlements: 32, routes: 1 },
    routes: [{ id: 'route-id', enabled: true }], aliases: [{ alias: 'older-name' }],
  };
  const updateMany = vi.fn(async ({ data }) => {
    Object.assign(model, data, { updatedAt: new Date(model.updatedAt.getTime() + 1) });
    return { count: 1 };
  });
  const tx = {
    aiModel: {
      findMany: vi.fn(async ({ where }) => {
        const status = where.status;
        const matches = typeof status === 'string' ? status === model.status : status?.not !== model.status;
        return matches ? [model] : [];
      }),
      findUnique: vi.fn(async (): Promise<typeof model | null> => model),
      updateMany,
      deleteMany: vi.fn(),
    },
    aiModelAlias: { findUnique: vi.fn(async () => ({ canonicalModel: model })) },
    adminOperation: { create: vi.fn() },
    $transaction: vi.fn(async (run: (client: unknown) => unknown) => run(tx)),
  };
  const prisma = tx as unknown as PrismaClient;
  const app = Fastify();
  apps.push(app);
  app.decorate('prisma', prisma);
  app.decorate('authenticateAdmin', async (request, reply) => {
    if (request.headers['x-test-admin'] !== 'authorized') await reply.code(403).send();
  });
  await app.register(adminRoutes, { prefix: '/v1/admin' });
  const post = (action: string, payload: object = { expectedUpdatedAt: model.updatedAt.toISOString() }) =>
    app.inject({ method: 'POST', url: `${url}/${action}`, headers, payload });
  const list = async (query = '') => (await app.inject({ method: 'GET', url: base + '/' + query, headers })).json().items;
  return { model, app, post, list, tx, prisma };
}

describe('admin model archive', () => {
  it('removes a used model without losing history or re-enabling it on restore', async () => {
    const { model, tx, post, list, prisma, app } = await fixture();
    expect(await list()).toMatchObject([{ canonicalModelKey: key, updatedAt: initial }]);
    expect((await post('archive')).json()).toEqual({ modelKey: key, status: 'ARCHIVED', visible: false, enabled: false });
    expect(tx.aiModel.updateMany).toHaveBeenCalledWith({
      where: { id: model.id, updatedAt: new Date(initial), status: 'PUBLISHED' },
      data: { status: 'ARCHIVED', enabled: false, visible: false },
    });
    expect(tx.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    expect(await list()).toEqual([]);
    expect(await list('?status=ARCHIVED')).toMatchObject([{ canonicalModelKey: key, status: 'ARCHIVED' }]);
    expect((await getPublicAiCatalog(prisma)).models).toEqual([]);
    await expect(resolveCatalogModel(prisma, key, 'chat')).rejects.toMatchObject({ code: 'MODEL_NOT_AVAILABLE' });
    tx.aiModel.findUnique.mockResolvedValueOnce(null);
    await expect(resolveCatalogModel(prisma, 'older-name', 'chat')).rejects.toMatchObject({ code: 'MODEL_NOT_AVAILABLE' });
    expect((await app.inject({
      method: 'PATCH', url, headers, payload: { status: 'PUBLISHED', enabled: true, visible: true },
    })).statusCode).toBe(409);
    expect((await post('archive')).statusCode).toBe(409);
    expect((await post('restore', { expectedUpdatedAt: initial })).statusCode).toBe(409);
    expect((await post('restore')).json()).toEqual({ modelKey: key, status: 'RETIRED', visible: false, enabled: false });
    expect((await post('restore')).statusCode).toBe(409);
    expect(await list('?status=ARCHIVED')).toEqual([]);
    expect(await list()).toMatchObject([{ status: 'RETIRED', enabled: false, visible: false }]);
    expect(tx.aiModel.deleteMany).not.toHaveBeenCalled();
    expect(tx.adminOperation.create.mock.calls.map(([item]) => item.data.result.action)).toEqual(['archive', 'restore']);
    expect(model._count).toMatchObject({ requests: 32, billingSettlements: 32, priceVersions: 3, routes: 1 });
  });

  it('restores a hidden draft without a published price as a draft', async () => {
    const { model, post } = await fixture();
    Object.assign(model, { status: 'DRAFT', visible: false, enabled: false });
    model._count.priceVersions = 0;
    expect((await post('archive')).statusCode).toBe(200);
    expect((await post('restore')).json()).toEqual({ modelKey: key, status: 'DRAFT', visible: false, enabled: false });
  });

  it('requires an authenticated administrator and a matching model revision for both actions', async () => {
    const { app, post, tx } = await fixture();
    for (const action of ['archive', 'restore']) {
      expect((await app.inject({ method: 'POST', url: `${url}/${action}`, payload: { expectedUpdatedAt: initial } })).statusCode).toBe(403);
      expect((await post(action, {})).statusCode).toBe(400);
      expect((await post(action, { expectedUpdatedAt: initial, enabled: true })).statusCode).toBe(400);
      expect((await post(action, { expectedUpdatedAt: '2026-01-01T00:00:00Z' })).statusCode).toBe(409);
    }
    expect((await app.inject({ method: 'PATCH', url, headers, payload: { status: 'ARCHIVED' } })).statusCode).toBe(400);
    expect(tx.aiModel.updateMany).not.toHaveBeenCalled();
    expect(tx.adminOperation.create).not.toHaveBeenCalled();
  });

  it('protects internal task bindings and fails closed on missing or concurrently changed models', async () => {
    const { model, tx, post } = await fixture();
    tx.aiModel.findUnique.mockResolvedValueOnce(null);
    expect((await post('archive')).statusCode).toBe(404);
    model._count.usageBindings = 1;
    expect((await post('archive')).json().message).toContain('Move internal usage bindings');
    expect(tx.aiModel.updateMany).not.toHaveBeenCalled();
    model._count.usageBindings = 0;
    tx.aiModel.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await post('archive')).statusCode).toBe(409);
    expect(tx.adminOperation.create).not.toHaveBeenCalled();
  });
});
