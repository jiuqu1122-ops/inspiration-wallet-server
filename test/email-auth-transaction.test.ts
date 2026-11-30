import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailAuthInternals } from '../src/modules/auth/email-auth.js';
import { hashLicenseMachineId } from '../src/modules/auth/license-verifier.js';
import { authRoutes } from '../src/modules/auth/routes.js';
import { jwtPlugin } from '../src/plugins/jwt.js';

const db = new PGlite();
const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 });
const app = Fastify();
let prisma: PrismaClient;

beforeAll(async () => {
  const migrations = new URL('../prisma/migrations/', import.meta.url);
  const entries = await readdir(migrations, { withFileTypes: true });
  for (const name of entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    await db.exec(await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'));
  }
  await server.start();
  prisma = new PrismaClient({
    datasourceUrl: `postgresql://postgres@${server.getServerConn()}/postgres?sslmode=disable&connection_limit=2`,
  });
  app.decorate('prisma', prisma);
  await app.register(jwtPlugin);
  await app.register(authRoutes, { prefix: '/v1/auth' });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await prisma?.$disconnect();
  await server.stop();
  await db.close();
});

async function issueCode(email: string) {
  const challengeId = randomUUID();
  const code = '123456';
  await prisma.emailVerificationChallenge.create({
    data: {
      id: challengeId,
      email,
      codeHash: emailAuthInternals.codeHash(challengeId, email, code),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  return { challengeId, email, code };
}

const readChallenge = (id: string) => prisma.emailVerificationChallenge.findUniqueOrThrow({ where: { id } });
const verify = (payload: Record<string, string>) =>
  app.inject({ method: 'POST', url: '/v1/auth/email/verify', payload });

describe('email verification transaction', () => {
  it('logs into the verified account from both a shared computer and a second computer', async () => {
    const email = 'device-conflict@example.test';
    const account = await prisma.user.create({ data: { email, displayName: 'Email account' } });
    const other = await prisma.user.create({ data: { email: 'other-device@example.test' } });
    const machineId = 'a'.repeat(64);
    await prisma.license.create({ data: {
      codeHash: 'conflicting-license',
      machineIdHash: hashLicenseMachineId(machineId),
      userId: other.id,
      customer: 'Other user',
    } });
    const payload = await issueCode(email);

    const shared = await verify({ ...payload, machineId, legacyLicense: 'stale-installation-data' });
    expect(shared.statusCode).toBe(200);
    expect(shared.json()).toMatchObject({ account: { user: { id: account.id } } });
    const otherLogin = await verify({ ...(await issueCode('other-device@example.test')), machineId, displayName: 'Other user' });
    expect(otherLogin.statusCode).toBe(200);
    expect(otherLogin.json()).toMatchObject({ account: { user: { id: other.id } } });
    const corrected = await verify({ ...(await issueCode(email)), machineId: 'b'.repeat(64) });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json()).toMatchObject({ account: { user: { id: account.id } } });
    expect((await readChallenge(payload.challengeId)).consumedAt).toBeInstanceOf(Date);
    expect(await prisma.license.findUniqueOrThrow({ where: { codeHash: 'conflicting-license' } }))
      .toMatchObject({ userId: other.id });
  });

  it('registers a separate wallet on a previously used computer with a stale local license', async () => {
    const existing = await prisma.user.create({ data: { email: 'prior-owner@example.test' } });
    const machineId = 'c'.repeat(64);
    const hash = hashLicenseMachineId(machineId);
    await prisma.license.create({ data: {
      id: 'emaildev_' + hash, codeHash: 'prior-email-device', machineIdHash: hash, userId: existing.id,
    } });
    const payload = await issueCode('new-owner@example.test');
    const result = await verify({ ...payload, machineId, displayName: 'New owner', legacyLicense: 'old-invalid-file' });
    expect(result.statusCode).toBe(200);
    expect(result.json().registration.isNewAccount).toBe(true);
    expect(result.json().account.user.id).not.toBe(existing.id);
    expect((await prisma.license.findUniqueOrThrow({ where: { id: 'emaildev_' + hash } })).userId).toBe(existing.id);
  });

  it('reuses the original code after supplying the missing registration name', async () => {
    const payload = await issueCode('registration-name@example.test');
    const incomplete = await verify(payload);
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json()).toMatchObject({ error: 'display_name_required' });
    expect((await readChallenge(payload.challengeId)).consumedAt).toBeNull();

    const registered = await verify({ ...payload, displayName: 'New registrant' });
    expect(registered.statusCode).toBe(200);
    expect(registered.json()).toMatchObject({ registration: { isNewAccount: true, displayName: 'New registrant' } });
    expect((await readChallenge(payload.challengeId)).consumedAt).toBeInstanceOf(Date);
  });

  it('consumes a correct code only once across concurrent submissions', async () => {
    const payload = await issueCode('simultaneous-login@example.test');
    await prisma.user.create({ data: { email: payload.email, displayName: 'Existing user' } });
    const responses = await Promise.all([verify(payload), verify(payload)]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 400]);
    const account = await prisma.user.findUniqueOrThrow({ where: { email: payload.email } });
    expect(await prisma.authSession.count({ where: { userId: account.id } })).toBe(1);
    expect((await readChallenge(payload.challengeId)).consumedAt).toBeInstanceOf(Date);
  });

  it('commits wrong attempts and rejects the correct code after lockout', async () => {
    const payload = await issueCode('attempt-lockout@example.test');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const wrong = await verify({ ...payload, code: '000000', displayName: 'Test user' });
      expect(wrong.statusCode).toBe(400);
      expect((await readChallenge(payload.challengeId)).attempts).toBe(attempt);
    }
    expect((await readChallenge(payload.challengeId)).consumedAt).toBeInstanceOf(Date);
    expect((await verify({ ...payload, displayName: 'Test user' })).statusCode).toBe(400);
    expect(await prisma.user.findUnique({ where: { email: payload.email } })).toBeNull();
  });

  it('rolls back account creation and code consumption if the session cannot be saved', async () => {
    const payload = await issueCode('session-write-failure@example.test');
    await db.exec(`
      CREATE FUNCTION reject_test_session() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'test session insert failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_test_session BEFORE INSERT ON "AuthSession"
        FOR EACH ROW EXECUTE FUNCTION reject_test_session();
    `);
    try {
      const response = await verify({ ...payload, displayName: 'New registrant' });
      expect(response.statusCode).toBe(500);
      expect(await readChallenge(payload.challengeId)).toMatchObject({ consumedAt: null, attempts: 0 });
      expect(await prisma.user.findUnique({ where: { email: payload.email } })).toBeNull();
    } finally {
      await db.exec('DROP TRIGGER reject_test_session ON "AuthSession"; DROP FUNCTION reject_test_session();');
    }
    expect((await verify({ ...payload, displayName: 'New registrant' })).statusCode).toBe(200);
  });
});
