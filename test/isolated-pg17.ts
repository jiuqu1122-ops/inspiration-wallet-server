import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';

// Explicit opt-in only. Do not fall back to DATABASE_URL or modify the maintenance DB.
export async function isolatedPg17() {
  const url = new URL(process.env.PERF_POSTGRES_URL!);
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/postgres') {
    throw new Error('Use a disposable PostgreSQL 17 on 127.0.0.1 with explicit port and /postgres');
  }
  url.search = '';
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const name = 'perf_' + randomUUID().replaceAll('-', '');
  let created = false;
  url.pathname = '/' + name;
  const sql = new Client({ connectionString: url.href });
  const prisma = new PrismaClient({ datasourceUrl: url.href, log: [{ emit: 'event', level: 'query' }] });
  async function close() {
    try {
      await prisma.$disconnect();
      await sql.end();
      if (created) await admin.query('DROP DATABASE ' + name);
    } finally { await admin.end(); }
  }
  try {
    const version = (await admin.query('SHOW server_version_num')).rows[0].server_version_num;
    if (Math.floor(Number(version) / 10000) !== 17) throw new Error('Expected PG 17');
    await admin.query('CREATE DATABASE ' + name);
    created = true;
    await sql.connect();
    const root = new URL('../prisma/migrations/', import.meta.url);
    const dirs = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort();
    for (const dir of dirs) await sql.query(await readFile(new URL(dir + '/migration.sql', root), 'utf8'));
    return { sql, prisma, close, url: url.href, version };
  } catch (error) { await close(); throw error; }
}
