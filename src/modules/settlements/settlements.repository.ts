import { inject, injectable } from 'tsyringe';
import { and, eq, desc, inArray } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { SettlementSchema } from './settlements.schema';
import { ExpensePoolSchema } from '@/modules/pools/pools.schema';
import { ISettlement } from './settlements.interface';

export interface ISettlementRepository {
  create(data: {
    id: string;
    poolId: string;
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
  findPendingByPool(poolId: string): Promise<ISettlement[]>;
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
    poolId: string;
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
    const pools = await this.db.client
      .select({ id: ExpensePoolSchema.id })
      .from(ExpensePoolSchema)
      .where(eq(ExpensePoolSchema.groupId, groupId));
    if (pools.length === 0) return [];
    const poolIds = pools.map((p) => p.id);
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(inArray(SettlementSchema.poolId, poolIds))
      .orderBy(desc(SettlementSchema.createdAt));
    return rows as unknown as ISettlement[];
  }

  async findPendingByPool(poolId: string): Promise<ISettlement[]> {
    const rows = await this.db.client
      .select()
      .from(SettlementSchema)
      .where(
        and(
          eq(SettlementSchema.poolId, poolId),
          eq(SettlementSchema.status, 'pending_verification'),
        ),
      );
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
