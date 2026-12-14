import { describe, expect, it } from 'vitest';
import { isolatedPg17 } from './isolated-pg17.js';
import { claimNextAiTask, cleanupCompletedAiTasks, createAiTask, findTaskStreamStart,
  findTaskStreamStatus, findUserAiTask, serializeAiTask } from '../src/modules/ai/task-service.js';
import { getInspirationShareDownload, getPublishedInspirationShare, listAdminInspirationShares,
  listPublishedInspirationShares } from '../src/modules/inspiration-space/service.js';

describe.skipIf(!process.env.PERF_POSTGRES_URL)('phase A projections on PG17', () => {
  it('preserves snapshot, ownership, payload, cursor and archive while narrowing reads', async () => {
    const { prisma, close } = await isolatedPg17();
    try {
      const owner = 'agent-1';
      await prisma.user.create({ data: { id: owner } });
      const payload = { messages: [{ role: 'user' as const, content: 'z'.repeat(100_000) }] };
      const input = { type: 'agent_chat' as const, protocolVersion: 2 as const, requestId: 'agent-request', payload };
      const { task } = await createAiTask(prisma, owner, input);
      await prisma.aiTask.update({ where: { id: task.id }, data: { payloadHash: null } });
      expect((await createAiTask(prisma, owner, input)).created).toBe(false);
      await expect(createAiTask(prisma, owner, { ...input, payload: { messages: [] } })).rejects.toThrow();
      const queries: string[] = [];
      prisma.$on('query', event => queries.push(event.query));
      const claimed = await claimNextAiTask(prisma, 'worker');
      expect(claimed?.resume).toBe(false);
      expect(claimed && !claimed.resume && claimed.payload).toEqual(payload);
      expect(queries.filter(sql => /^(SELECT|UPDATE)/.test(sql))).toHaveLength(4);
      expect(queries.slice(0, 2).join(' ')).not.toMatch(/\."payload"|\."error"|\."result"/);
      const row = await prisma.aiTask.update({ where: { id: task.id }, data: {
        status: 'SUCCEEDED', completedAt: new Date(0), result: { a: 'ok' }, error: { message: 'example' },
      } });
      expect(await findTaskStreamStatus(prisma, 'other', task.id)).toBeNull();
      expect(Object.keys((await findTaskStreamStart(prisma, owner, task.id))!).sort()).toEqual(
        ['archivedAt', 'eventFloorSequence', 'lastEventSequence', 'protocolVersion']);
      expect(Object.keys((await findTaskStreamStatus(prisma, owner, task.id))!).sort()).toEqual(
        ['archivedAt', 'lastEventSequence', 'status']);
      const snapshot = (await findUserAiTask(prisma, owner, task.id))!;
      expect(serializeAiTask(snapshot)).toEqual(serializeAiTask(row));
      expect(Object.keys(snapshot)).not.toContain('payload');
      queries.length = 0;
      await cleanupCompletedAiTasks(prisma, new Date());
      expect(queries[0]?.split(' FROM ')[0]).not.toMatch(/payload|result|error|completionCheckpoint/);
      const archived = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(archived.eventFloorSequence).toEqual(row.lastEventSequence);
      expect(archived.archivedAt).toBeInstanceOf(Date);
      expect(await prisma.aiTaskEvent.count()).toBe(0);
    } finally { await close(); }
  }, 30000);

  it('preserves mixed pages, admin Markdown, preview metadata, search and original downloads', async () => {
    const { prisma, close } = await isolatedPg17();
    try {
      const text = '可靠的长内容'.repeat(30000);
      for (const kind of ['WORKFLOW', 'PROMPT', 'AGENT', 'NODE_PRESET'] as const) {
        const jsonPayload = { version: 1, type: 'inspiration-drawer-' + kind.toLowerCase() + '-share',
          prompt: text, markdown: text, original: text };
        await prisma.inspirationShare.create({ data: {
          kind, id: kind, status: 'PUBLISHED', authorName: 'owner', title: kind, fileName: 'x', jsonPayload,
          publishedAt: new Date(0), previews: { create: [2, 1].map(i => ({ id: kind+i, objectKey: kind+i,
            sortOrder: i, sizeBytes: 20, mimeType: 'image/png', width: 100, height: 50 })) },
        } });
        expect((await getInspirationShareDownload(prisma, kind))?.jsonPayload).toEqual(jsonPayload);
      }
      const first = await listPublishedInspirationShares(prisma, { limit: 2 });
      const last = await listPublishedInspirationShares(prisma, { limit: 2, cursor: first.nextCursor! });
      const cards = [...first.items, ...last.items];
      expect(cards.map(c => c.kind)).toEqual(['WORKFLOW', 'PROMPT', 'NODE_PRESET', 'AGENT']);
      expect(last.nextCursor).toBeNull();
      for (const card of cards) {
        const detail = await getPublishedInspirationShare(prisma, card.id);
        expect(JSON.parse(JSON.stringify(card))).toEqual(JSON.parse(JSON.stringify(detail)));
        expect(card.previews[0]?.sortOrder).toBe(1);
      }
      expect(cards[1]?.prompt).toBe(text);
      expect((await listPublishedInspirationShares(prisma, { limit: 10, query: 'agent' })).items).toHaveLength(1);
      const admin = await listAdminInspirationShares(prisma, { limit: 10 });
      expect(admin.items.find(card => card.kind === 'AGENT')?.agentMarkdown).toBe(text);
      expect(admin.items.find(card => card.kind === 'PROMPT')?.prompt).toBe(text);
    } finally { await close(); }
  }, 30000);
});
