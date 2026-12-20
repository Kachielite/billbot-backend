import 'reflect-metadata';
import crypto from 'crypto';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { Express } from 'express';
import { Pool } from 'pg';
import { container } from 'tsyringe';

const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.pathname !== '/billbot_test') {
  throw new Error('Tests only run against the throwaway database. Use `npm test`.');
}

export const db = new Pool({ connectionString: url.toString() });
let server: Server;
let base = '';

export async function startApp() {
  const { configureContainer } = await import('../src/init-dependencies');
  const { default: App } = await import('../src/app');
  const { APP_TOKENS } = await import('../src/common/constants/app.tokens');
  await configureContainer();
  container.resolve(App);
  const app = container.resolve<Express>(APP_TOKENS.EXPRESS_APP);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

export async function stopApp() {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  const { default: Database } = await import('../src/common/lib/database');
  await container.resolve(Database).close();
  await db.end();
}

export interface TestUser {
  id: string;
  token: string;
}

export async function makeUser(name: string): Promise<TestUser> {
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await db.query('INSERT INTO users (id, name, email) VALUES ($1,$2,$3)', [id, name, `${id}@t.t`]);
  await db.query(
    "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1,$2,$3, now() + interval '1 day')",
    [crypto.randomUUID(), id, hash],
  );
  return { id, token };
}

/** Creates a group and one tab containing all the given users. The first user is admin. */
export async function makeTab(users: TestUser[], name = 'Trip', createdAt = new Date()) {
  const groupId = crypto.randomUUID();
  await db.query('INSERT INTO groups (id, name, invite_code, created_by) VALUES ($1,$2,$3,$4)', [
    groupId,
    'Family',
    crypto.randomBytes(5).toString('hex'),
    users[0].id,
  ]);
  for (const [i, u] of users.entries()) {
    await db.query(
      'INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES ($1,$2,$3,$4)',
      [groupId, u.id, i === 0 ? 'admin' : 'member', createdAt],
    );
  }
  return { groupId, poolId: await addTab(groupId, users, name, createdAt) };
}

export async function addTab(groupId: string, users: TestUser[], name: string, at = new Date()) {
  const poolId = crypto.randomUUID();
  await db.query(
    'INSERT INTO expense_pools (id, group_id, name, created_by, created_at) VALUES ($1,$2,$3,$4,$5)',
    [poolId, groupId, name, users[0].id, at],
  );
  for (const u of users) {
    await db.query('INSERT INTO pool_members (pool_id, user_id, joined_at) VALUES ($1,$2,$3)', [
      poolId,
      u.id,
      at,
    ]);
  }
  return poolId;
}

export async function api(
  user: TestUser,
  method: string,
  path: string,
  body?: Record<string, unknown>,
) {
  const takesFiles = method === 'POST' && /\/(expenses|settlements)$/.test(path);
  const form = new FormData();
  for (const [k, v] of Object.entries(body ?? {})) {
    form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${user.token}`,
      ...(body && !takesFiles && { 'Content-Type': 'application/json' }),
    },
    body: body && (takesFiles ? form : JSON.stringify(body)),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}

export const addExpense = (u: TestUser, poolId: string, amount: number, extra = {}) =>
  api(u, 'POST', `/pools/${poolId}/expenses`, { amount, ...extra });

export const pay = (from: TestUser, to: TestUser, poolId: string, amount: number) =>
  api(from, 'POST', `/pools/${poolId}/settlements`, { toUserId: to.id, amount });
