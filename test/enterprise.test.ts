import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jwtPlugin } from '../src/plugins/jwt.js';
import { adminRoutes } from '../src/modules/admin/routes.js';
import { enterpriseRoutes } from '../src/modules/enterprise/routes.js';
import { accountRoutes } from '../src/modules/users/routes.js';
import { authRoutes } from '../src/modules/auth/routes.js';
import { emailAuthInternals } from '../src/modules/auth/email-auth.js';
import { releaseCredits, reserveCredits, settleCredits } from '../src/modules/ai/service.js';
import { createAiTask, claimNextAiTask } from '../src/modules/ai/task-service.js';
import { runClaimedModelTask } from '../src/modules/ai/model-task-runner.js';

const db = new PGlite();
const socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 });
const app = Fastify();
let prisma: PrismaClient;
const auth = new Map<string, string>();
const api = (account: string, payload?: object, url = '/enterprise') => app.inject({
  method: payload ? 'POST' : 'GET', headers: { authorization: auth.get(account) ?? '' }, url, ...(payload ? { payload } : {}),
});
const admin = '/admin/users/owner/enterprise';
const email = 'member@example.test';
const transfer = (memberId: string, amount: string, direction = 'allocate') =>
  ({ action: 'transfer', memberId, amount, direction, operationId: randomUUID() });
const balance = async (userId: string) => (await prisma.wallet.findUniqueOrThrow({ where: { userId } })).availableCredits.toString();

beforeAll(async () => {
  const root = new URL('../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    await db.exec(await readFile(new URL(entry.name + '/migration.sql', root), 'utf8'));
  }
  await socket.start();
  prisma = new PrismaClient({ datasourceUrl: 'postgresql://postgres@' + socket.getServerConn() + '/postgres?sslmode=disable&connection_limit=1' });
  app.decorate('prisma', prisma);
  app.decorate('authenticateAdmin', async (req, reply) => {
    if (req.headers.authorization !== 'test-operator') await reply.code(401).send();
  });
  await app.register(jwtPlugin);
  await app.register(async authApp => {
    await authApp.register(rateLimit, { global: false, hook: 'preHandler' });
    await authApp.register(authRoutes, { prefix: '/auth' });
  });
  await app.register(adminRoutes, { prefix: '/admin' });
  await app.register(enterpriseRoutes, { prefix: '/enterprise' });
  await app.register(accountRoutes);
  app.post('/hold', { preHandler: app.authenticateAccessToken }, async req => {
    const { credits, id } = req.body as { credits: string, id: string };
    return { id: await reserveCredits(prisma, { userId: req.user.sub, credits, clientRequestId: id,
      capability: 'LLM', logicalModel: 'test-chat', description: 'private prompt' }) };
  });
  app.post('/queue', { preHandler: app.authenticateAccessToken }, async req =>
    createAiTask(prisma, req.user.sub, { type: 'agent_chat', protocolVersion: 2,
      requestId: 'queued-enterprise', payload: { messages: [{ role: 'user', content: 'test' }], model: 'unavailable' } }));
  await app.ready();
  auth.set('admin', 'test-operator');
  for (const name of ['owner', 'member', 'second', 'stranger', 'member-other-device']) {
    const userId = name === 'member-other-device' ? 'member' : name;
    if (name === userId) await prisma.user.create({ data: { id: name, email: name + '@example.test', emailVerifiedAt: new Date(),
      wallet: { create: { availableCredits: userId === 'owner' ? 100 : 15 } } } });
    const sessionId = randomUUID();
    const licenseId = name + '-device';
    await prisma.license.create({ data: { id: licenseId, userId, codeHash: randomUUID(), edition: 'ENTERPRISE' } });
    await prisma.authSession.create({ data: { id: sessionId, userId, licenseId, refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 3600000) } });
    auth.set(name, 'Bearer ' + app.jwt.sign({ sub: userId, tokenType: 'access', sessionId, licenseId }));
  }
}, 30000);
afterAll(async () => { await app.close(); await prisma?.$disconnect(); await socket.stop(); await db.close(); });

describe.sequential('enterprise budgets on an isolated database', () => {
  let memberId: string;
  it('requires platform provisioning and consent for invitations, even with a legacy enterprise license', async () => {
    expect((await api('owner')).statusCode).toBe(403);
    expect((await api('owner', undefined, '/account')).json().enterprise).toBeUndefined();
    const open = { action: 'open', name: '工作室', seatLimit: 1 };
    expect((await api('owner', open, admin)).statusCode).toBe(401);
    expect((await api('admin', open, admin)).json().company.name).toBe('工作室');
    expect((await api('owner', { action: 'invite', email: 'unknown@example.test' })).statusCode).toBe(400);
    expect((await api('owner', { action: 'invite', email })).statusCode).toBe(200);
    memberId = (await api('owner')).json().members[0].id;
    const direct = { action: 'add', email: 'second@example.test' };
    expect((await api('admin', direct, admin)).statusCode).toBe(409);
    expect((await api('owner', { action: 'limit', seatLimit: 2 })).statusCode).toBe(400);
    expect((await api('admin', { action: 'limit', seatLimit: 0 }, admin)).statusCode).toBe(200);
    expect((await api('member', { action: 'respond', accept: true, memberId })).statusCode).toBe(409);
    expect((await api('admin', { action: 'limit', seatLimit: 2 }, admin)).statusCode).toBe(200);
    expect((await api('owner', transfer(memberId, '1'))).statusCode).toBe(403);
    expect((await api('member', { action: 'select', memberId })).statusCode).toBe(403);
    expect((await api('stranger', { action: 'respond', accept: true, memberId })).statusCode).toBe(404);
    expect((await api('member', { action: 'respond', accept: true, memberId })).statusCode).toBe(200);
    const added = await api('admin', { action: 'add', email: 'second@example.test' }, admin);
    expect(added.json().company.members.find((m: {email:string}) => m.email.startsWith('second')).joined).toBe(true);
    expect((await api('second', { action: 'select', memberId })).statusCode).toBe(403);
    expect((await api('second', { action: 'ledger', memberId })).statusCode).toBe(403);
    expect((await api('stranger', transfer(memberId, '1'))).statusCode).toBe(403);
  });
  it('counts pending invitations, releases withdrawn seats and preserves members after a reduction', async () => {
    const invite = { action: 'invite', email: 'stranger@example.test' };
    expect((await api('owner', invite)).statusCode).toBe(409);
    await api('admin', { action: 'limit', seatLimit: 3 }, admin);
    expect((await api('owner', invite)).statusCode).toBe(200);
    const id = (await api('owner')).json().members.find((m: { email: string }) => m.email === invite.email).id;
    expect((await api('owner', { action: 'withdraw', memberId: id })).statusCode).toBe(200);
    expect((await api('owner', invite)).statusCode).toBe(200);
    const next = (await api('owner')).json().members.find((m: { email: string }) => m.email === invite.email).id;
    expect((await api('stranger', { action: 'respond', memberId: next, accept: false })).statusCode).toBe(200);
    await api('admin', { action: 'limit', seatLimit: 1 }, admin);
    expect((await api('owner')).json().members).toHaveLength(2);
    expect((await api('owner', invite)).statusCode).toBe(409);
  });
  it('moves only available credits and deduplicates retries', async () => {
    const move = transfer(memberId, '30.000001');
    expect((await api('owner', move)).statusCode).toBe(200);
    expect((await api('owner', move)).statusCode).toBe(200);
    expect((await api('owner', { ...move, amount: '40' })).statusCode).toBe(409);
    expect((await api('owner', transfer(memberId, '75'))).statusCode).toBe(409);
    for (const invalid of ['0', '-1', '0.0000001', '1e3']) {
      expect((await api('owner', transfer(memberId, invalid))).statusCode).toBe(400);
    }
    expect(await balance('owner')).toBe('69.999999');
    expect(await balance('member')).toBe('15');
  });
  it('selects per device, shares one budget, freezes existing receipts and keeps personal spending private', async () => {
    const reserve = (who: string, id: string, credits: string) => api(who, { id, credits }, '/hold');
    expect((await api('member', { action: 'select', memberId })).statusCode).toBe(200);
    expect((await api('member', undefined, '/account')).json().enterprise.selectedMemberId).toBe(memberId);
    expect((await api('member-other-device', undefined, '/account')).json().enterprise.selectedMemberId).toBeNull();
    const personal = await reserve('member-other-device', 'personal', '1');
    await api('member-other-device', { action: 'select', memberId });
    const business = await reserve('member-other-device', 'business', '24');
    expect(business.statusCode).toBe(200);
    expect(personal.statusCode).toBe(200);
    expect((await api('owner', transfer(memberId, '7', 'reclaim'))).statusCode).toBe(409);
    expect((await reserve('member', 'no-fallback', '7')).statusCode).toBe(402);
    expect(await balance('member')).toBe('14');
    expect((await api('member', {}, '/queue')).statusCode).toBe(200);
    await api('member-other-device', { action: 'select', memberId: null });
    expect((await api('member', undefined, '/account')).json().enterprise.selectedMemberId).toBe(memberId);
    await api('member', { action: 'select', memberId: null });
    expect((await api('member', undefined, '/account')).json().enterprise.selectedMemberId).toBeNull();
    const task = await claimNextAiTask(prisma, 'worker');
    expect(task?.billingMemberId).toBe(memberId);
    await runClaimedModelTask(prisma, task!, { taskId: task!.id, workerId: 'worker', attemptId: task!.attemptId! });
    await settleCredits(prisma, 'member', business.json().id, { chargedCredits: '12', description: 'private prompt' });
    await settleCredits(prisma, 'member', business.json().id, { chargedCredits: '12' });
    await settleCredits(prisma, 'member', personal.json().id, { chargedCredits: '1', description: 'personal expense' });
    const member = (await api('owner')).json().members.find((m: {id:string}) => m.id === memberId);
    expect(member).toMatchObject({ consumedCredits: '12.000000', availableCredits: '18.000001', reservedCredits: '0.000000' });
    const ledger = await api('owner', { action: 'ledger', memberId });
    expect(ledger.json().items.filter((e: {type:string}) => e.type === 'CHARGE')).toMatchObject([{ amount: '-12.000000', model: 'test-chat' }]);
    expect(ledger.body).not.toMatch(/private prompt|personal expense/);
    expect(await prisma.walletLedger.count({ where: { userId: 'member', type: 'CHARGE' } })).toBe(1);
    await api('member', { action: 'select', memberId });
    const failed = await reserve('member', 'cancel', '10');
    await api('member', { action: 'select', memberId: null });
    await releaseCredits(prisma, 'member', failed.json().id);
    await releaseCredits(prisma, 'member', failed.json().id);
    expect((await api('owner', transfer(memberId, '18.000001', 'reclaim'))).statusCode).toBe(200);
    expect(await balance('owner')).toBe('88');
    expect(await balance('member')).toBe('14');
  });
});

describe.sequential('company-created accounts', () => {
  const ownerPanel = '/admin/users/second/enterprise';
  const create = { action: 'create', username: 'Studio.01', password: ' demo pass 42 ', displayName: '设计成员' };
  const credentials = { username: 'studio.01', password: create.password, machineId: '1'.repeat(64) };
  const login = (overrides: Record<string, string> = {}) =>
    api('public', { ...credentials, ...overrides }, '/auth/enterprise/login');
  let memberId: string;
  let userId: string;
  let license: string;

  it('shares the platform seat limit with invitations and direct additions and validates input', async () => {
    expect((await api('stranger', create)).statusCode).toBe(403);
    expect((await api('admin', { action: 'open', name: '二组', seatLimit: 1 }, ownerPanel)).statusCode).toBe(200);
    for (const invalid of [{ username: 'a@b.example' }, { username: 'xx' }, { password: 'short' },
      { password: '        ' }, { displayName: 'a' }, { seatLimit: 100 }]) {
      const result = await api('second', { ...create, ...invalid });
      expect(result.statusCode).toBe(400);
      expect(result.body).not.toContain(create.password);
    }
    expect((await api('second', { action: 'invite', email })).statusCode).toBe(200);
    expect((await api('second', create)).statusCode).toBe(409);
    const pending = (await api('second')).json().members[0];
    await api('second', { action: 'withdraw', memberId: pending.id });
    const before = await prisma.user.count();
    const responses = await Promise.all([api('second', create), api('second', create)]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(await prisma.user.count()).toBe(before + 1);
    expect((await api('admin', { action: 'add', email }, ownerPanel)).statusCode).toBe(409);
    const result = await api('second');
    expect(result.json()).toMatchObject({ seatLimit: 1, members: [{
      username: 'studio.01', email: null, joined: true, displayName: create.displayName, availableCredits: '0.000000',
    }] });
    memberId = result.json().members[0].id;
    const member = await prisma.enterpriseMember.findUniqueOrThrow({ where: { id: memberId }, include: { login: true } });
    userId = member.userId;
    expect(member.login?.passwordHash).not.toContain(create.password);
    expect(result.body).not.toMatch(/password|scrypt|demo pass/);
    expect(await balance(userId)).toBe('0');
    expect((await api('second', transfer(memberId, '3'))).statusCode).toBe(200);
    expect(await balance('second')).toBe('12');
    expect((await prisma.walletLedger.findFirstOrThrow({ where: { userId: 'second' } })).description).toContain('studio.01');
  });

  it('preserves identity across companies, and never exposes password material to admins', async () => {
    const before = await prisma.user.count();
    await api('admin', { action: 'limit', seatLimit: 3 }, admin);
    const duplicate = await api('owner', { ...create, username: 'STUDIO.01' });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().message).toContain('已被使用');
    expect(await prisma.user.count()).toBe(before);
    expect((await api('owner')).json().members).toHaveLength(2);
    const panel = await api('admin', undefined, ownerPanel);
    expect(panel.json().company.members[0].username).toBe('studio.01');
    const users = await api('admin', undefined, '/admin/users?query=studio.01');
    expect(users.json().items).toContainEqual(expect.objectContaining({ id: userId, enterpriseUsername: 'studio.01' }));
    const user = await api('admin', undefined, '/admin/users/' + userId);
    expect(user.json().enterpriseUsername).toBe('studio.01');
    expect(panel.body + users.body + user.body).not.toMatch(/password|scrypt|demo pass/);
  });

  it('requires the correct password and device, then signs into the allocated budget without email', async () => {
    const wrong = await login({ password: create.password.trim() });
    const unknown = await login({ username: 'missing-account' });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json()).toEqual(wrong.json());
    expect(wrong.json().error).toBe('invalid_enterprise_credentials');
    expect((await login({ machineId: '' })).statusCode).toBe(400);
    expect(await prisma.authSession.count({ where: { userId } })).toBe(0);
    const ok = await login({ username: ' Studio.01 ' });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toContain('no-store');
    expect(ok.body).not.toMatch(/password|scrypt|demo pass/);
    expect(ok.json().account).toMatchObject({
      user: { id: userId, email: null, displayName: create.displayName },
      enterprise: { username: 'studio.01', selectedMemberId: memberId, owner: null,
        memberships: [{ id: memberId, joined: true, availableCredits: '3.000000' }] },
    });
    license = ok.json().license;
    auth.set('child', 'Bearer ' + ok.json().accessToken);
    expect((await api('child', create)).statusCode).toBe(403);
    expect((await api('child', { id: 'studio-job', credits: '1' }, '/hold')).statusCode).toBe(200);
    expect((await api('second')).json().members[0].availableCredits).toBe('2.000000');
    expect(await balance(userId)).toBe('0');
    const sync = { license, machineId: credentials.machineId };
    expect((await api('public', { ...sync, machineId: '3'.repeat(64) }, '/auth/email/sync')).statusCode).toBe(401);
    expect((await api('public', sync, '/auth/email/sync')).json().account.user.id).toBe(userId);
    expect((await api('child', { action: 'select', memberId: null })).statusCode).toBe(200);
    expect((await login()).json().account.enterprise.selectedMemberId).toBeNull();
    const other = await login({ machineId: '2'.repeat(64) });
    expect(other.json().account.enterprise.selectedMemberId).toBe(memberId);
    expect((await api('child', undefined, '/account')).json().enterprise.selectedMemberId).toBeNull();
    const refresh = await api('public', { refreshToken: other.json().refreshToken }, '/auth/refresh');
    auth.set('refreshed', 'Bearer ' + refresh.json().accessToken);
    expect((await api('refreshed', undefined, '/account')).json().enterprise.selectedMemberId).toBe(memberId);
  });

  it('keeps email registration on the same machine separate and respects disabled accounts', async () => {
    const email = 'new-login@example.test', challengeId = randomUUID(), code = '123456';
    await prisma.emailVerificationChallenge.create({ data: { id: challengeId, email,
      codeHash: emailAuthInternals.codeHash(challengeId, email, code), expiresAt: new Date(Date.now() + 60_000) } });
    const registration = await api('public', {
      email, challengeId, code, legacyLicense: license, machineId: credentials.machineId, displayName: '独立账号',
    }, '/auth/email/verify');
    expect(registration.statusCode).toBe(200);
    expect(registration.json().account.user.id).not.toBe(userId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email).toBeNull();
    await prisma.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
    expect((await login()).statusCode).toBe(403);
    expect((await api('child', undefined, '/account')).statusCode).toBe(401);
    expect((await api('public', { license, machineId: credentials.machineId }, '/auth/email/sync')).statusCode).toBe(403);
  });

  it('scopes admin statement access to the selected owner or child and checks cursors', async () => {
    const childPanel = '/admin/users/' + userId + '/enterprise';
    const query = '/ledger?memberId=' + memberId;
    const child = await api('admin', undefined, childPanel);
    expect(child.json()).toMatchObject({ company: null, accounts: [
      { id: memberId, userId, ownerId: 'second', username: 'studio.01', revoked: false, reservedCredits: '1.000000' },
    ] });
    expect((await api('second', undefined, ownerPanel + query)).statusCode).toBe(401);
    expect((await api('admin', undefined, admin + query)).statusCode).toBe(403);
    const lines = await api('admin', undefined, ownerPanel + query);
    expect(lines.json()).toEqual((await api('admin', undefined, childPanel + query)).json());
    expect(lines.body + child.body).not.toMatch(/private prompt|password|scrypt|demo pass/);
    expect(lines.json().items).toContainEqual(expect.objectContaining({
      requestId: expect.any(String), amount: '-1.000000', type: 'RESERVE', model: 'test-chat',
    }));
    const foreign = await prisma.enterpriseLedger.findFirstOrThrow({ where: { memberId: { not: memberId } } });
    expect((await api('admin', undefined, childPanel + query + '&cursor=' + foreign.id)).statusCode).toBe(400);
    const old = new Date('2020-01-01T00:00:00Z');
    await prisma.enterpriseLedger.createMany({ data: Array.from({ length: 50 }, () => ({
      memberId, type: 'ADJUSTMENT' as const, amount: 0, balanceAfter: 0, createdAt: old,
    })) });
    const first = (await api('admin', undefined, childPanel + query)).json();
    const second = (await api('admin', undefined, childPanel + query + '&cursor=' + first.nextCursor)).json();
    expect(first.items).toHaveLength(50);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map(line => line.id)).size).toBe(52);
  });

  it('rolls back a blocked revocation, reclaims unused credits once and preserves history', async () => {
    await prisma.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });
    const revoke = { action: 'revoke' };
    expect((await api('second', revoke, ownerPanel)).statusCode).toBe(401);
    expect((await api('admin', revoke, ownerPanel)).statusCode).toBe(409);
    expect((await api('second')).json().members[0].reservedCredits).toBe('1.000000');
    expect(await balance('second')).toBe('12');
    const job = await prisma.aiRequest.findFirstOrThrow({ where: { billingMemberId: memberId } });
    await settleCredits(prisma, userId, job.id, { chargedCredits: '1' });
    await api('admin', { action: 'limit', seatLimit: 3 }, ownerPanel);
    await api('admin', { action: 'add', email }, ownerPanel);
    await api('second', { action: 'invite', email: 'stranger@example.test' });
    const invited = await prisma.enterpriseMember.findFirstOrThrow({ where: { enterprise: { ownerId: 'second' }, userId: 'member' } });
    expect((await api('second', transfer(invited.id, '0.000001'))).statusCode).toBe(200);
    await api('member', { action: 'select', memberId: invited.id });
    for (let i = 0; i < 2; i++) expect((await api('admin', revoke, ownerPanel)).json()).toEqual({ company: null });
    expect(await balance('second')).toBe('14');
    expect(await balance('member')).toBe('14');
    expect(await balance(userId)).toBe('0');
    expect(await prisma.license.count({ where: { billingMemberId: { in: [invited.id, memberId] } } })).toBe(0);
    expect((await api('second')).statusCode).toBe(403);
    expect((await api('second', undefined, '/account')).json().enterprise.owner).toBeNull();
    expect((await api('member', { action: 'select', memberId: invited.id })).statusCode).toBe(403);
    expect((await api('second', transfer(memberId, '1'))).statusCode).toBe(403);
    expect((await api('second', { action: 'invite', email })).statusCode).toBe(403);
    expect((await api('second', { action: 'ledger', memberId })).statusCode).toBe(403);
    expect((await login()).statusCode).toBe(401);
    const archived = (await api('admin', undefined, ownerPanel)).json();
    expect(archived.company).toBeNull();
    expect(archived.archivedCompany.members).toHaveLength(2);
    const ledger = (await api('admin', undefined, ownerPanel + '/ledger?memberId=' + memberId)).json();
    expect(ledger.items).toContainEqual(expect.objectContaining({ amount: '-2.000000', balanceAfter: '0.000000' }));
    const reopened = await api('admin', { action: 'open', name: '新二组', seatLimit: 2 }, ownerPanel);
    expect(reopened.json().company).toMatchObject({ name: '新二组', seatLimit: 2 });
    expect(reopened.json().company.members).toHaveLength(2);
    expect((await login()).json().account.enterprise.memberships[0].availableCredits).toBe('0.000000');
  });
});

describe.sequential('enterprise expiry and personal wallet corrections', () => {
  it('denies new enterprise spending at expiry without moving balances or blocking settlement', async () => {
    const company = (await api('owner')).json();
    expect(company).toMatchObject({ expiresAt: null, expired: false });
    const memberId = company.members.find((m: { email: string }) => m.email === email).id;
    const limit = { action: 'limit', seatLimit: 4 };
    const expiresAt = new Date(Date.now() - 60_000).toISOString();
    expect((await api('owner', { ...limit, expiresAt }, admin)).statusCode).toBe(401);
    expect((await api('admin', { ...limit, expiresAt: 'invalid' }, admin)).statusCode).toBe(400);
    expect((await api('owner', transfer(memberId, '5'))).statusCode).toBe(200);
    expect((await api('member', { action: 'select', memberId })).statusCode).toBe(200);
    const job = await api('member', { id: 'before-expiry', credits: '2' }, '/hold');
    expect(job.statusCode).toBe(200);
    const personal = await balance('member');
    expect((await api('admin', { ...limit, expiresAt }, admin)).json().company).toMatchObject({ expired: true, expiresAt });
    expect((await api('admin', limit, admin)).json().company.expiresAt).toEqual(expiresAt);
    expect((await api('member', undefined, '/account')).json().enterprise).toMatchObject({
      selectedMemberId: memberId, memberships: expect.arrayContaining([expect.objectContaining({ id: memberId, expired: true })]),
    });
    expect((await api('owner', undefined, '/account')).json().enterprise.owner).toMatchObject({ expiresAt, expired: true });
    expect((await api('owner', { action: 'invite', email: 'stranger@example.test' })).statusCode).toBe(403);
    expect((await api('owner', transfer(memberId, '1'))).statusCode).toBe(403);
    expect((await api('member', { id: 'expired', credits: '1' }, '/hold')).statusCode).toBe(402);
    await settleCredits(prisma, 'member', job.json().id, { chargedCredits: '1' });
    expect(await balance('member')).toBe(personal);
    expect((await api('owner', { action: 'ledger', memberId })).statusCode).toBe(200);
    expect((await api('owner', transfer(memberId, '4', 'reclaim'))).statusCode).toBe(200);
    expect((await api('member', { action: 'select', memberId: null })).statusCode).toBe(200);
    expect((await api('member', { action: 'select', memberId })).statusCode).toBe(403);
    const future = new Date(Date.now() + 3600000).toISOString();
    expect((await api('admin', { ...limit, expiresAt: future }, admin)).json().company.expired).toBe(false);
    expect((await api('member', { action: 'select', memberId })).statusCode).toBe(200);
    expect((await api('admin', { ...limit, expiresAt: null }, admin)).json().company.expiresAt).toBeNull();
  });

  it('deducts just the available personal credits once and audits the exact decimal and reason', async () => {
    const path = '/admin/users/stranger/credits/deduct';
    const input = { amount: '12.999999', reason: '纠正误发', operationId: randomUUID() };
    const job = await api('stranger', { id: 'held-during-correction', credits: '2' }, '/hold');
    expect(job.statusCode).toBe(200);
    expect((await api('owner', input, path)).statusCode).toBe(401);
    for (const amount of ['-1', '1.0000001', '1e1', '0', '0.000000']) {
      expect((await api('admin', { ...input, amount }, path)).statusCode).toBe(400);
    }
    expect((await api('admin', { ...input, reason: ' ' }, path)).statusCode).toBe(400);
    expect((await api('admin', { ...input, amount: '13.000001' }, path)).statusCode).toBe(409);
    const responses = await Promise.all([api('admin', input, path), api('admin', input, path)]);
    expect(responses.map(r => r.json().duplicate).sort()).toEqual([false, true]);
    expect(responses[0]!.json().ledger.id).toBe(responses[1]!.json().ledger.id);
    expect(responses[0]!.json().wallet).toMatchObject({ availableCredits: '0.000001', reservedCredits: '2.000000' });
    expect((await api('admin', { ...input, amount: '1' }, path)).statusCode).toBe(409);
    expect((await api('admin', input, '/admin/users/member/credits/deduct')).statusCode).toBe(409);
    const rows = await prisma.walletLedger.findMany({ where: { userId: 'stranger', type: 'ADJUSTMENT' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount.toString()).toBe('-12.999999');
    expect(rows[0]!.description).toContain(input.reason);
    expect(await prisma.adminOperation.count({ where: { type: 'DEDUCT_CREDITS', userId: 'stranger' } })).toBe(1);
    await releaseCredits(prisma, 'stranger', job.json().id);
    expect(await balance('stranger')).toBe('2.000001');
  });
});
