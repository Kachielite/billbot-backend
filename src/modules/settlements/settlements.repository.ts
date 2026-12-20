import { inject, injectable } from 'tsyringe';
import { and, eq, desc, isNull, or, sql } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { SettlementSchema } from './settlements.schema';
import { MoneyScope } from '@/modules/expenses/expenses.repository';
import { ISettlement } from './settlements.interface';

export interface ISettlementRepository {
  create(data: {
    id: string;
    poolId: string | null;
    groupId: string;
    fromUser: string;
    toUser: string;
    amount: string;
    currency: string;
    proofUrl?: string | null;
    note?: string | null;
  }): Promise<ISettlement>;
  findById(id: string): Promise<ISettlement | null>;
  findByPool(poolId: string): Promise<ISettlement[]>;
  findByGroup(groupId: string): Promise<ISettlement[]>;
  /**
   * Payments still to be confirmed. A tab's include payments for its whole group, which may
   * cover the same debt.
   */
  findPending(scope: MoneyScope): Promise<ISettlement[]>;
  /** Confirms or disputes a payment. Returns null if someone already did. */
  resolve(
    id: string,
    data: Partial<{
      status: string;
      disputedReason: string | null;
      confirmedAt: Date | null;
    }>,
  ): Promise<ISettlement | null>;
}

@injectable()
class SettlementRepositoryImpl implements ISettlementRepository {
  constructor(@inject(Database) private db: Database) {}

  async create(data: {
    id: string;
    poolId: string | null;
    groupId: string;
    fromUser: string;
    toUser: string;
    amount: string;
    currency: string;
    proofUrl?: string | null;
    note?: string | null;
  }): Promise<ISettlement> {
    const [row] = await this.db.client.insert(SettlementSchema).values(data).returning();
    return row as unknown as ISettlement;
  }

  async findById(id: string): Promise<ISettlement | null> {
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(eq(SettlementSchema.id, id))
      .limit(1);
    return (rows[0] as unknown as ISettlement) ?? null;
  }

  async findByPool(poolId: string): Promise<ISettlement[]> {
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(eq(SettlementSchema.poolId, poolId))
      .orderBy(desc(SettlementSchema.createdAt));
    return rows as unknown as ISettlement[];
  }

  async findByGroup(groupId: string): Promise<ISettlement[]> {
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(eq(SettlementSchema.groupId, groupId))
      .orderBy(desc(SettlementSchema.createdAt));
    return rows as unknown as ISettlement[];
  }

  async findPending(scope: MoneyScope): Promise<ISettlement[]> {
    const relevant =
      'groupId' in scope
        ? eq(SettlementSchema.groupId, scope.groupId)
        : or(
            eq(SettlementSchema.poolId, scope.poolId),
            and(
              isNull(SettlementSchema.poolId),
              sql`${SettlementSchema.groupId} = (SELECT group_id FROM expense_pools WHERE id = ${scope.poolId})`,
            ),
          );
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(and(relevant, eq(SettlementSchema.status, 'pending_verification')));
    return rows as unknown as ISettlement[];
  }

  async resolve(
    id: string,
    data: Partial<{
      status: string;
      disputedReason: string | null;
      confirmedAt: Date | null;
    }>,
  ): Promise<ISettlement | null> {
    const updateData: Partial<typeof SettlementSchema.$inferInsert> = {};
    if (data.status !== undefined) updateData.status = data.status;
    if (data.disputedReason !== undefined) updateData.disputedReason = data.disputedReason;
    if (data.confirmedAt !== undefined) updateData.confirmedAt = data.confirmedAt;

    const [row] = await this.db.client
      .update(SettlementSchema)
      .set(updateData)
      .where(and(eq(SettlementSchema.id, id), eq(SettlementSchema.status, 'pending_verification')))
      .returning();
    return (row as unknown as ISettlement) ?? null;
  }
}

export default SettlementRepositoryImpl;
