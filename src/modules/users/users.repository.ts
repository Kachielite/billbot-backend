import { inject, injectable } from 'tsyringe';
import { and, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { DEFAULT_CURRENCY } from '@/common/utils/currency';
import { ROUNDING_TOLERANCE } from '@/common/utils/money';
import { UserSchema } from './users.schema';
import { isTaken, usernamesFor } from './username';
import { IUser, ICreateUser, IUpdateUser } from './users.interface';
import { GroupMemberSchema } from '@/modules/groups/groups.schema';
import { PoolMemberSchema } from '@/modules/pools/pools.schema';
import { SettlementSchema } from '@/modules/settlements/settlements.schema';

export interface IUserRepository {
  create(data: ICreateUser): Promise<IUser>;
  findById(id: string): Promise<IUser | null>;
  findByIds(ids: string[]): Promise<IUser[]>;
  findByEmail(email: string): Promise<IUser | null>;
  findByPhone(phone: string): Promise<IUser | null>;
  findByUsername(username: string): Promise<IUser | null>;
  /** Gives them the first free one made from their name, if they have none. */
  giveUsername(user: IUser): Promise<IUser>;
  findByGoogleId(googleId: string): Promise<IUser | null>;
  findByAppleId(appleId: string): Promise<IUser | null>;
  update(id: string, data: IUpdateUser): Promise<IUser>;
  searchRelatedUsers(userId: string, query: string): Promise<IUser[]>;
  /**
   * Removes everything that identifies a person. Their expenses stay, under a placeholder name,
   * because other people's balances depend on them. They leave every group where they are even.
   */
  erase(userId: string): Promise<void>;
}

@injectable()
class UserRepositoryImpl implements IUserRepository {
  constructor(@inject(Database) private db: Database) {}

  async create(data: ICreateUser): Promise<IUser> {
    const [row] = await this.db.client
      .insert(UserSchema)
      .values({
        id: data.id,
        name: data.name,
        email: data.email ?? null,
        phone: data.phone ?? null,
        avatarUrl: data.avatarUrl ?? null,
        currency: data.currency ?? DEFAULT_CURRENCY,
        googleId: data.googleId ?? null,
        appleId: data.appleId ?? null,
      })
      .returning();
    return row as unknown as IUser;
  }

  async findById(id: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.id, id))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async findByIds(ids: string[]): Promise<IUser[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.client.select().from(UserSchema).where(inArray(UserSchema.id, ids));
    return rows as unknown as IUser[];
  }

  async findByEmail(email: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.email, email))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async findByPhone(phone: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.phone, phone))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async findByUsername(username: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.username, username))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async giveUsername(user: IUser): Promise<IUser> {
    if (user.username) return user;
    for (const username of usernamesFor(user.name)) {
      try {
        const [row] = await this.db.client
          .update(UserSchema)
          .set({ username })
          .where(and(eq(UserSchema.id, user.id), isNull(UserSchema.username)))
          .returning();
        // Nothing changed when another request got there first
        return (row as unknown as IUser) ?? (await this.findById(user.id)) ?? user;
      } catch (error) {
        if (!isTaken(error)) throw error;
      }
    }
    return user;
  }

  async findByGoogleId(googleId: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.googleId, googleId))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async findByAppleId(appleId: string): Promise<IUser | null> {
    const rows = await this.db.client
      .select()
      .from(UserSchema)
      .where(eq(UserSchema.appleId, appleId))
      .limit(1);
    return (rows[0] as unknown as IUser) ?? null;
  }

  async update(id: string, data: IUpdateUser): Promise<IUser> {
    const updateData: Partial<typeof UserSchema.$inferInsert> = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.username !== undefined) updateData.username = data.username;
    if (data.email !== undefined) updateData.email = data.email;
    if (data.phone !== undefined) updateData.phone = data.phone;
    if (data.avatarUrl !== undefined) updateData.avatarUrl = data.avatarUrl;
    if (data.currency !== undefined) updateData.currency = data.currency;
    if (data.googleId !== undefined) updateData.googleId = data.googleId;
    if (data.appleId !== undefined) updateData.appleId = data.appleId;

    const [row] = await this.db.client
      .update(UserSchema)
      .set(updateData)
      .where(eq(UserSchema.id, id))
      .returning();
    return row as unknown as IUser;
  }

  async erase(userId: string): Promise<void> {
    await this.db.transaction(async () => {
      const run = (query: ReturnType<typeof sql>) => this.db.client.execute(query);
      const { rows } = await run(sql`
        SELECT m.group_id, COALESCE(SUM(
          CASE WHEN s.settled OR s.owed_by = e.paid_by THEN 0
               WHEN e.paid_by = ${userId} THEN s.amount_remaining
               WHEN s.owed_by = ${userId} THEN -s.amount_remaining ELSE 0 END), 0)::float AS net
        FROM group_members m
        LEFT JOIN expense_pools p ON p.group_id = m.group_id
        LEFT JOIN expenses e ON e.pool_id = p.id
        LEFT JOIN expense_splits s ON s.expense_id = e.id
        WHERE m.user_id = ${userId} GROUP BY m.group_id`);
      // Someone else has to be able to run each group
      await run(sql`
        UPDATE group_members g SET role = 'admin'
        WHERE (g.group_id, g.user_id) IN (
          SELECT DISTINCT ON (o.group_id) o.group_id, o.user_id FROM group_members o
          JOIN group_members me ON me.group_id = o.group_id AND me.user_id = ${userId}
          WHERE o.user_id <> ${userId} AND NOT EXISTS (
            SELECT 1 FROM group_members a
            WHERE a.group_id = o.group_id AND a.role = 'admin' AND a.user_id <> ${userId})
          ORDER BY o.group_id, o.joined_at)`);
      await run(sql`UPDATE group_members SET role = 'member' WHERE user_id = ${userId}`);
      for (const { group_id, net } of rows as Array<{ group_id: string; net: number }>) {
        if (Math.abs(net) > ROUNDING_TOLERANCE) continue;
        await run(sql`DELETE FROM pool_members WHERE user_id = ${userId}
          AND pool_id IN (SELECT id FROM expense_pools WHERE group_id = ${group_id})`);
        await run(
          sql`DELETE FROM group_members WHERE user_id = ${userId} AND group_id = ${group_id}`,
        );
      }
      await run(sql`UPDATE expenses SET is_recurring = false, next_occurrence_at = NULL
        WHERE (paid_by = ${userId} OR next_bill->>'paidBy' = ${userId}) AND is_recurring`);
      await run(sql`DELETE FROM blocks WHERE blocker_id = ${userId} OR blocked_id = ${userId}`);
      await run(sql`UPDATE reports SET reporter_id = NULL WHERE reporter_id = ${userId}`);
      await run(sql`DELETE FROM sessions WHERE user_id = ${userId}`);
      await run(sql`DELETE FROM device_tokens WHERE user_id = ${userId}`);
      await run(sql`DELETE FROM notification_preferences WHERE user_id = ${userId}`);
      await run(sql`DELETE FROM notifications WHERE user_id = ${userId}`);
      await run(sql`UPDATE invites SET username = NULL
        WHERE username = (SELECT username FROM users WHERE id = ${userId})`);
      await run(sql`UPDATE users SET name = 'Someone who left', username = NULL, email = NULL, phone = NULL,
        avatar_url = NULL, google_id = NULL, apple_id = NULL WHERE id = ${userId}`);
    });
  }

  async searchRelatedUsers(userId: string, query: string): Promise<IUser[]> {
    // Collect group co-members
    const userGroups = await this.db.client
      .selectDistinct({ groupId: GroupMemberSchema.groupId })
      .from(GroupMemberSchema)
      .where(eq(GroupMemberSchema.userId, userId));

    const groupIds = userGroups.map((r) => r.groupId);
    let groupMateIds: string[] = [];
    if (groupIds.length > 0) {
      const rows = await this.db.client
        .selectDistinct({ userId: GroupMemberSchema.userId })
        .from(GroupMemberSchema)
        .where(
          and(inArray(GroupMemberSchema.groupId, groupIds), ne(GroupMemberSchema.userId, userId)),
        );
      groupMateIds = rows.map((r) => r.userId);
    }

    // Collect pool co-members
    const userPools = await this.db.client
      .selectDistinct({ poolId: PoolMemberSchema.poolId })
      .from(PoolMemberSchema)
      .where(eq(PoolMemberSchema.userId, userId));

    const poolIds = userPools.map((r) => r.poolId);
    let poolMateIds: string[] = [];
    if (poolIds.length > 0) {
      const rows = await this.db.client
        .selectDistinct({ userId: PoolMemberSchema.userId })
        .from(PoolMemberSchema)
        .where(and(inArray(PoolMemberSchema.poolId, poolIds), ne(PoolMemberSchema.userId, userId)));
      poolMateIds = rows.map((r) => r.userId);
    }

    // Collect settlement counterparties
    const sent = await this.db.client
      .selectDistinct({ userId: SettlementSchema.toUser })
      .from(SettlementSchema)
      .where(eq(SettlementSchema.fromUser, userId));

    const received = await this.db.client
      .selectDistinct({ userId: SettlementSchema.fromUser })
      .from(SettlementSchema)
      .where(eq(SettlementSchema.toUser, userId));

    const settlementIds = [...sent.map((r) => r.userId), ...received.map((r) => r.userId)].filter(
      Boolean,
    ) as string[];

    const relatedIds = [...new Set([...groupMateIds, ...poolMateIds, ...settlementIds])];
    if (relatedIds.length === 0) return [];

    const searchTerm = `%${query}%`;
    const users = await this.db.client
      .select()
      .from(UserSchema)
      .where(
        and(
          inArray(UserSchema.id, relatedIds),
          or(ilike(UserSchema.name, searchTerm), ilike(UserSchema.email, searchTerm)),
        ),
      )
      .limit(20);

    return users as unknown as IUser[];
  }
}

export default UserRepositoryImpl;
