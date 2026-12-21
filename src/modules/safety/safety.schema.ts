import { pgTable, primaryKey, text, timestamp, varchar } from 'drizzle-orm/pg-core';
import { UserSchema } from '@/modules/users/users.schema';

export const BlockSchema = pgTable(
  'blocks',
  {
    blockerId: text('blocker_id')
      .references(() => UserSchema.id, { onDelete: 'cascade' })
      .notNull(),
    blockedId: text('blocked_id')
      .references(() => UserSchema.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.blockerId, t.blockedId] }) }),
);

export const ReportSchema = pgTable('reports', {
  id: text('id').primaryKey(),
  reporterId: text('reporter_id').references(() => UserSchema.id, { onDelete: 'set null' }),
  userId: text('user_id').notNull(),
  groupId: text('group_id').notNull(),
  expenseId: text('expense_id'),
  reason: varchar('reason', { length: 20 }).notNull(),
  details: text('details'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
