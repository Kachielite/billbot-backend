/* eslint-disable no-console, @typescript-eslint/no-explicit-any */
import crypto from 'crypto';
import http from 'http';
import { Pool } from 'pg';

const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.pathname !== '/billbot_dev') {
  throw new Error('This only runs against the throwaway database. Use `npm run dev:local`.');
}
const db = new Pool({ connectionString: url.toString() });
const base = `http://127.0.0.1:${process.env.PORT}/v1`;
const people = ['Ada', 'Bayo', 'Chi', 'Tolu', 'Musa', 'New'];
const ids: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: Record<string, unknown>) {
  const isForm = method === 'POST' && /\/(expenses|settlements)$/.test(path);
  const form = new FormData();
  for (const [k, v] of Object.entries(body ?? {})) {
    form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer dev-${who.toLowerCase()}`,
      ...(body && !isForm && { 'Content-Type': 'application/json' }),
    },
    body: body && (isForm ? form : JSON.stringify(body)),
  });
  const json = (await res.json()) as any;
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`);
  return json;
}

async function makeGroup(
  name: string,
  emoji: string,
  color: string,
  who: string[],
  currency?: string,
) {
  const [first, ...rest] = who;
  const group = await call(first, 'POST', '/groups', {
    name,
    emoji,
    color,
    ...(currency && { currency }),
  });
  for (const p of rest) {
    await db.query('INSERT INTO group_members (group_id, user_id, role) VALUES ($1,$2,$3)', [
      group.id,
      ids[p],
      p === 'Bayo' ? 'admin' : 'member',
    ]);
  }
  return group.id as string;
}

async function seed() {
  for (const name of people) {
    ids[name] = crypto.randomUUID();
    const token = crypto.createHash('sha256').update(`dev-${name.toLowerCase()}`).digest('hex');
    const email = `${name.toLowerCase()}@example.com`;
    await db.query('INSERT INTO users (id, name, email) VALUES ($1,$2,$3)', [
      ids[name],
      name,
      email,
    ]);
    await db.query(
      "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1,$2,$3, now() + interval '30 days')",
      [crypto.randomUUID(), ids[name], token],
    );
  }
  const { rows } = await db.query('SELECT id, slug FROM categories');
  const cat = Object.fromEntries(rows.map((r) => [r.slug, r.id]));

  const family = await makeGroup('Family', '🏠', '#1B7A48', ['Ada', 'Bayo', 'Chi']);

  // Last month, all paid back
  const past = new Date();
  past.setUTCDate(0);
  const last = await call('Ada', 'POST', `/groups/${family}/pools`, {
    name: past.toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    memberIds: [ids.Ada, ids.Bayo, ids.Chi],
  });
  const old = `/pools/${last.id}/expenses`;
  await call('Chi', 'POST', old, {
    amount: 30000,
    description: 'Light bill',
    categoryId: cat.electricity,
  });
  await call('Bayo', 'POST', old, { amount: 15000, description: 'Water', categoryId: cat.water });
  const paid = await call('Ada', 'POST', `/groups/${family}/settlements`, {
    toUserId: ids.Chi,
    amount: 15000,
  });
  await call('Chi', 'POST', `/settlements/${paid.id}/confirm`);
  await db.query('UPDATE expense_pools SET created_at=$1 WHERE id=$2', [past, last.id]);
  await db.query('UPDATE expenses SET created_at=$1 WHERE pool_id=$2', [past, last.id]);
  await db.query('UPDATE activities SET created_at=$1', [past]);
  await db.query('UPDATE settlements SET created_at=$1, confirmed_at=$1', [past]);

  // This month
  const now = `/groups/${family}/expenses`;
  await call('Bayo', 'POST', now, {
    amount: 15000,
    description: 'Internet',
    categoryId: cat.internet,
    isRecurring: true,
    recurrenceFrequency: 'monthly',
  });
  await call('Ada', 'POST', now, {
    amount: 22000,
    description: 'Cooking gas',
    categoryId: cat.gas,
  });
  await call('Ada', 'POST', now, {
    amount: 38000,
    description: 'Groceries',
    categoryId: cat.groceries,
  });

  const trip = await makeGroup('Lagos trip', '🚗', '#C8F0D8', ['Bayo', 'Tolu', 'Ada']);
  await call('Bayo', 'POST', `/groups/${trip}/expenses`, {
    amount: 12000,
    description: 'Fuel',
    categoryId: cat.fuel,
    splits: [
      { userId: ids.Bayo, amount: 6000 },
      { userId: ids.Tolu, amount: 6000 },
    ],
  });
  await call('Tolu', 'POST', `/groups/${trip}/settlements`, { toUserId: ids.Bayo, amount: 6000 });
  await makeGroup('Book club', '📚', '#F5A823', ['Bayo', 'Musa']);
  const away = await makeGroup('Lisbon', '✈️', '#145939', ['Musa', 'Tolu'], 'EUR');
  await call('Musa', 'POST', `/groups/${away}/expenses`, {
    amount: 85.5,
    description: 'Dinner',
    categoryId: cat.eating_out,
  });
  const home = await makeGroup('Flat', '🏠', '#1B7A48', ['Musa', 'Tolu']);
  await call('Musa', 'POST', `/groups/${home}/expenses`, {
    amount: 24000,
    description: 'Light bill',
    categoryId: cat.electricity,
  });
  await call('Ada', 'POST', `/groups/${family}/reminders/${ids.Bayo}`);

  const invite = await call('Ada', 'POST', `/groups/${family}/invites`, {
    email: 'new@example.com',
  });
  console.log(`\nReady at ${base}\nJoin code for dev-new: ${invite.code}\n`);
}

// Pictures stay in memory here, and every receipt reads the same. Nothing goes to outside services.
const pictures: Buffer[] = [];
http
  .createServer((req, res) => {
    const picture = pictures[Number(req.url?.slice(1))];
    res.writeHead(picture ? 200 : 404, { 'Content-Type': 'image/jpeg' }).end(picture);
  })
  .listen(Number(process.env.PORT) + 1);
require('../src/common/lib/storage').uploadFile = async (_f: string, _p: string, data: Buffer) =>
  `http://localhost:${Number(process.env.PORT) + 1}/${pictures.push(data) - 1}`;
require('../src/common/lib/ai-parser').parseReceipt = async () => ({
  amount: 18450,
  currency: 'NGN',
  merchant: 'Corner Shop',
  description: 'Weekend shopping',
  category: 'Groceries',
  date: null,
});

require('../src/index');
(async () => {
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${process.env.PORT}/health`).catch(() => null)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await seed();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
