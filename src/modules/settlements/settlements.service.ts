import { inject, injectable } from 'tsyringe';
import { v4 as uuidv4 } from 'uuid';
import { ISettlementRepository } from './settlements.repository';
import { ISettlement, ISettlementDTO } from './settlements.interface';
import { CreateSettlementDTO, DisputeSettlementDTO } from './settlements.dto';
import { IGeneralResponse } from '@/common/types/interface';
import { IPoolRepository } from '@/modules/pools/pools.repository';
import { IExpenseRepository, MoneyScope } from '@/modules/expenses/expenses.repository';
import { IGroupRepository } from '@/modules/groups/groups.repository';
import { WebhookDispatcher } from '@/modules/webhooks/webhooks.dispatcher';
import { IActivityRepository } from '@/modules/activities/activities.repository';
import NotificationService, {
  INotificationService,
} from '@/modules/notifications/notifications.service';
import { uploadFile } from '@/common/lib/storage';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerException,
  ResourceNotFoundException,
} from '@/common/exception';
import logger from '@/common/lib/logger';
import Database from '@/common/lib/database';
import { ROUNDING_TOLERANCE } from '@/common/utils/money';
import { formatMoney, getCurrencySymbol } from '@/common/utils/currency';

export interface ISettlementService {
  createSettlement(
    poolId: string,
    fromUserId: string,
    data: CreateSettlementDTO,
    proofFile?: Express.Multer.File,
  ): Promise<ISettlementDTO>;
  /** Pays towards everything owed in the group, whichever month it is from. */
  createGroupSettlement(
    groupId: string,
    fromUserId: string,
    data: CreateSettlementDTO,
    proofFile?: Express.Multer.File,
  ): Promise<ISettlementDTO>;
  listSettlements(poolId: string, userId: string): Promise<ISettlementDTO[]>;
  listGroupSettlements(groupId: string, userId: string): Promise<ISettlementDTO[]>;
  getSettlement(settlementId: string, userId: string): Promise<ISettlementDTO>;
  confirmSettlement(settlementId: string, userId: string): Promise<IGeneralResponse<null>>;
  disputeSettlement(
    settlementId: string,
    userId: string,
    data: DisputeSettlementDTO,
  ): Promise<IGeneralResponse<null>>;
}

@injectable()
class SettlementService implements ISettlementService {
  constructor(
    @inject('ISettlementRepository') private settlementRepository: ISettlementRepository,
    @inject('IPoolRepository') private poolRepository: IPoolRepository,
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject(WebhookDispatcher) private webhookDispatcher: WebhookDispatcher,
    @inject('IActivityRepository') private activityRepository: IActivityRepository,
    @inject(NotificationService) private notificationService: INotificationService,
    @inject('IGroupRepository') private groupRepository: IGroupRepository,
    @inject(Database) private db: Database,
  ) {}

  private logActivity(
    actorId: string,
    poolId: string | undefined,
    type: string,
    metadata: Record<string, unknown>,
  ): void {
    if (!poolId) return;
    this.activityRepository
      .create({ id: uuidv4(), actorId, poolId, type, metadata })
      .catch((err: unknown) => logger.warn(`Failed to log activity (${type}): ${err}`));
  }

  async createSettlement(
    poolId: string,
    fromUserId: string,
    data: CreateSettlementDTO,
    proofFile?: Express.Multer.File,
  ): Promise<ISettlementDTO> {
    logger.info(
      `Create settlement in pool ${poolId} from user ${fromUserId} to ${data.toUserId}, amount: ${data.amount}`,
    );
    try {
      const pool = await this.poolRepository.findById(poolId);
      if (!pool) {
        logger.warn(`Pool not found: ${poolId}`);
        throw new ResourceNotFoundException('Pool not found.');
      }

      const member = await this.poolRepository.getMember(poolId, fromUserId);
      if (!member) {
        logger.warn(`User ${fromUserId} is not a member of pool ${poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const toMember = await this.poolRepository.getMember(poolId, data.toUserId);
      if (!toMember) {
        logger.warn(`Recipient ${data.toUserId} is not a member of pool ${poolId}`);
        throw new BadRequestException('Recipient is not a member of this pool.');
      }

      return await this.recordPayment({ poolId }, pool.groupId, fromUserId, data, proofFile);
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error creating settlement: ${error}`);
      throw new InternalServerException('Failed to create settlement.');
    }
  }

  async createGroupSettlement(
    groupId: string,
    fromUserId: string,
    data: CreateSettlementDTO,
    proofFile?: Express.Multer.File,
  ): Promise<ISettlementDTO> {
    logger.info(`Create settlement in group ${groupId} from user ${fromUserId}`);
    await this.assertInGroup(groupId, fromUserId);
    if (!(await this.groupRepository.getMember(groupId, data.toUserId))) {
      throw new BadRequestException('That person is not in this group.');
    }
    return this.recordPayment({ groupId }, groupId, fromUserId, data, proofFile);
  }

  async listGroupSettlements(groupId: string, userId: string): Promise<ISettlementDTO[]> {
    await this.assertInGroup(groupId, userId);
    const settlements = await this.settlementRepository.findByGroup(groupId);
    return settlements.map((s) => this.mapToDTO(s));
  }

  private async assertInGroup(groupId: string, userId: string): Promise<void> {
    if (!(await this.groupRepository.getMember(groupId, userId))) {
      throw new ForbiddenException('You are not a member of this group.');
    }
  }

  private lock(scope: MoneyScope): Promise<void> {
    return 'poolId' in scope
      ? this.poolRepository.lock(scope.poolId)
      : this.poolRepository.lockGroup(scope.groupId);
  }

  /** Activity belongs to a tab, so a payment for the whole group shows under its newest one. */
  private async tabForActivity(scope: MoneyScope): Promise<string | undefined> {
    if ('poolId' in scope) return scope.poolId;
    return (await this.poolRepository.findByGroup(scope.groupId, 1, 0)).pools[0]?.id;
  }

  private async recordPayment(
    scope: MoneyScope,
    groupId: string,
    fromUserId: string,
    data: CreateSettlementDTO,
    proofFile?: Express.Multer.File,
  ): Promise<ISettlementDTO> {
    const poolId = 'poolId' in scope ? scope.poolId : null;
    const currency = (await this.groupRepository.findById(groupId))?.currency ?? 'NGN';

    if (fromUserId === data.toUserId) {
      logger.warn(`User ${fromUserId} attempted to settle with themselves`);
      throw new BadRequestException('Cannot settle with yourself.');
    }

    let proofUrl: string | null = null;
    if (proofFile) {
      const proofPath = `settlements/${poolId ?? groupId}/${uuidv4()}-${proofFile.originalname}`;
      try {
        proofUrl = await uploadFile('billbot', proofPath, proofFile.buffer, proofFile.mimetype);
      } catch (err) {
        logger.warn(`Failed to upload settlement proof: ${err}`);
      }
    }

    // Check and save under one lock, so a double tap cannot record the payment twice
    const settlement = await this.db.transaction(async () => {
      await this.lock(scope);
      await this.assertPaymentIsOwed(scope, fromUserId, data.toUserId, data.amount, currency);
      return this.settlementRepository.create({
        id: uuidv4(),
        poolId,
        groupId,
        fromUser: fromUserId,
        toUser: data.toUserId,
        amount: data.amount.toString(),
        currency,
        proofUrl,
        note: data.note ?? null,
      });
    });

    this.webhookDispatcher.dispatch(groupId, 'settlement.submitted', {
      settlement_id: settlement.id,
      from_user: fromUserId,
      to_user: data.toUserId,
      amount: data.amount,
    });
    this.logActivity(fromUserId, await this.tabForActivity(scope), 'settlement.submitted', {
      settlement_id: settlement.id,
      amount: data.amount.toString(),
      currency,
      to_user_id: data.toUserId,
    });

    // Notify the payee — they need to confirm or dispute
    this.notificationService
      .notify(
        data.toUserId,
        'settlement.submitted',
        'Payment awaiting confirmation',
        `You have a payment of ${formatMoney(currency, data.amount)} waiting for your confirmation.`,
        {
          action: 'confirm_settlement',
          settlement_id: settlement.id,
          pool_id: poolId,
          group_id: groupId,
          from_user: fromUserId,
          amount: data.amount.toString(),
        },
      )
      .catch(() => {});

    logger.info(`Settlement ${settlement.id} created in pool ${poolId}`);
    return this.mapToDTO(settlement);
  }

  async listSettlements(poolId: string, userId: string): Promise<ISettlementDTO[]> {
    logger.info(`Listing settlements for pool ${poolId}, requested by user ${userId}`);
    try {
      const member = await this.poolRepository.getMember(poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const settlements = await this.settlementRepository.findByPool(poolId);
      logger.info(`Found ${settlements.length} settlement(s) for pool ${poolId}`);
      return settlements.map((s) => this.mapToDTO(s));
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      logger.error(`Error listing settlements: ${error}`);
      throw new InternalServerException('Failed to list settlements.');
    }
  }

  async getSettlement(settlementId: string, userId: string): Promise<ISettlementDTO> {
    logger.info(`Fetching settlement ${settlementId}, requested by user ${userId}`);
    try {
      const settlement = await this.settlementRepository.findById(settlementId);
      if (!settlement) {
        logger.warn(`Settlement not found: ${settlementId}`);
        throw new ResourceNotFoundException('Settlement not found.');
      }

      if (settlement.poolId) {
        const member = await this.poolRepository.getMember(settlement.poolId, userId);
        if (!member) {
          logger.warn(
            `User ${userId} is not a member of pool ${settlement.poolId} — access denied`,
          );
          throw new ForbiddenException('Access denied.');
        }
      } else {
        await this.assertInGroup(settlement.groupId as string, userId);
      }

      logger.info(`Settlement ${settlementId} fetched successfully`);
      return this.mapToDTO(settlement);
    } catch (error) {
      if (error instanceof ResourceNotFoundException || error instanceof ForbiddenException)
        throw error;
      logger.error(`Error fetching settlement: ${error}`);
      throw new InternalServerException('Failed to fetch settlement.');
    }
  }

  async confirmSettlement(settlementId: string, userId: string): Promise<IGeneralResponse<null>> {
    logger.info(`Confirm settlement ${settlementId} requested by user ${userId}`);
    try {
      const settlement = await this.settlementRepository.findById(settlementId);
      if (!settlement) {
        logger.warn(`Settlement not found: ${settlementId}`);
        throw new ResourceNotFoundException('Settlement not found.');
      }

      if (settlement.toUser !== userId) {
        logger.warn(
          `User ${userId} is not the payee for settlement ${settlementId} — confirm denied`,
        );
        throw new ForbiddenException('Only the payee can confirm a settlement.');
      }

      if (settlement.status !== 'pending_verification') {
        logger.warn(`Settlement ${settlementId} is already ${settlement.status} — cannot confirm`);
        throw new BadRequestException(`Settlement is already ${settlement.status}.`);
      }

      const scope = scopeOf(settlement);
      await this.db.transaction(async () => {
        if (scope) await this.lock(scope);
        const resolved = await this.settlementRepository.resolve(settlementId, {
          status: 'settled',
          confirmedAt: new Date(),
        });
        if (!resolved) throw new BadRequestException('Settlement has already been handled.');

        if (scope && settlement.fromUser && settlement.toUser) {
          await this.markSplitsAsSettled(
            scope,
            settlement.fromUser,
            settlement.toUser,
            parseFloat(settlement.amount),
          );
          await this.clearCancelledDebts(scope);
        }
      });

      if (scope && settlement.fromUser && settlement.toUser) {
        const groupId = settlement.groupId;
        if (groupId) {
          this.webhookDispatcher.dispatch(groupId, 'settlement.confirmed', {
            settlement_id: settlementId,
          });
        }
        this.logActivity(userId, await this.tabForActivity(scope), 'settlement.confirmed', {
          settlement_id: settlementId,
          amount: settlement.amount,
          currency: settlement.currency,
          from_user_id: settlement.fromUser,
        });

        // Notify the payer their payment was accepted
        this.notificationService
          .notify(
            settlement.fromUser,
            'settlement.confirmed',
            'Your payment was confirmed',
            `Your payment of ${formatMoney(settlement.currency, settlement.amount)} has been confirmed.`,
            {
              action: 'view_settlement',
              settlement_id: settlementId,
              pool_id: settlement.poolId,
              group_id: groupId,
              amount: settlement.amount,
            },
          )
          .catch(() => {});
      }

      // Auto-mark the payee's settlement.submitted notification as read
      this.notificationService
        .markReadByMeta(userId, 'settlement.submitted', { settlement_id: settlementId })
        .catch(() => {});

      logger.info(`Settlement ${settlementId} confirmed by user ${userId}`);
      return {
        success: true,
        message: 'Settlement confirmed. Splits marked as settled.',
        data: null,
      };
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error confirming settlement: ${error}`);
      throw new InternalServerException('Failed to confirm settlement.');
    }
  }

  async disputeSettlement(
    settlementId: string,
    userId: string,
    data: DisputeSettlementDTO,
  ): Promise<IGeneralResponse<null>> {
    logger.info(`Dispute settlement ${settlementId} requested by user ${userId}`);
    try {
      const settlement = await this.settlementRepository.findById(settlementId);
      if (!settlement) {
        logger.warn(`Settlement not found: ${settlementId}`);
        throw new ResourceNotFoundException('Settlement not found.');
      }

      if (settlement.toUser !== userId) {
        logger.warn(
          `User ${userId} is not the payee for settlement ${settlementId} — dispute denied`,
        );
        throw new ForbiddenException('Only the payee can dispute a settlement.');
      }

      if (settlement.status !== 'pending_verification') {
        logger.warn(`Settlement ${settlementId} is already ${settlement.status} — cannot dispute`);
        throw new BadRequestException(`Settlement is already ${settlement.status}.`);
      }

      const resolved = await this.settlementRepository.resolve(settlementId, {
        status: 'disputed',
        disputedReason: data.reason,
      });
      if (!resolved) throw new BadRequestException('Settlement has already been handled.');

      const scope = scopeOf(settlement);
      if (settlement.groupId) {
        this.webhookDispatcher.dispatch(settlement.groupId, 'settlement.disputed', {
          settlement_id: settlementId,
          reason: data.reason,
        });
      }
      if (scope) {
        this.logActivity(userId, await this.tabForActivity(scope), 'settlement.disputed', {
          settlement_id: settlementId,
          amount: settlement.amount,
          from_user_id: settlement.fromUser,
          reason: data.reason,
        });
      }

      // Auto-mark the payee's settlement.submitted notification as read
      this.notificationService
        .markReadByMeta(userId, 'settlement.submitted', { settlement_id: settlementId })
        .catch(() => {});

      // Notify the payer — their payment was rejected
      if (settlement.fromUser) {
        this.notificationService
          .notify(
            settlement.fromUser,
            'settlement.disputed',
            'Your payment was disputed',
            `Your payment has been disputed. Reason: ${data.reason}`,
            {
              action: 'view_dispute',
              settlement_id: settlementId,
              pool_id: settlement.poolId,
              group_id: settlement.groupId,
              reason: data.reason,
            },
          )
          .catch(() => {});
      }

      logger.info(`Settlement ${settlementId} disputed by user ${userId}`);
      return { success: true, message: 'Settlement disputed.', data: null };
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error disputing settlement: ${error}`);
      throw new InternalServerException('Failed to dispute settlement.');
    }
  }

  private mapToDTO(settlement: ISettlement): ISettlementDTO {
    return {
      id: settlement.id,
      pool_id: settlement.poolId,
      group_id: settlement.groupId,
      from_user: settlement.fromUser,
      to_user: settlement.toUser,
      amount: settlement.amount,
      currency: getCurrencySymbol(settlement.currency),
      proof_url: settlement.proofUrl,
      note: settlement.note,
      status: settlement.status,
      disputed_reason: settlement.disputedReason,
      confirmed_at: settlement.confirmedAt,
      created_at: settlement.createdAt,
    };
  }

  /** Rejects payments beyond what is owed, counting payments still awaiting confirmation. */
  private async assertPaymentIsOwed(
    scope: MoneyScope,
    fromUser: string,
    toUser: string,
    amount: number,
    currency: string,
  ): Promise<void> {
    const [nets, pending] = await Promise.all([
      this.expenseRepository.getNetBalances(scope),
      this.settlementRepository.findPending(scope),
    ]);
    const where = 'poolId' in scope ? 'tab' : 'group';
    const sum = (list: ISettlement[]) => list.reduce((t, s) => t + parseFloat(s.amount), 0);
    const format = (n: number) => formatMoney(currency, n);

    const owed = Math.max(0, -(nets.get(fromUser) ?? 0));
    const waiting = sum(pending.filter((s) => s.fromUser === fromUser));
    if (owed <= ROUNDING_TOLERANCE) {
      throw new BadRequestException(`You don't owe anything in this ${where}.`);
    }
    if (amount > owed - waiting + ROUNDING_TOLERANCE) {
      throw new BadRequestException(
        waiting > 0
          ? `You owe ${format(owed)} in this ${where}, and ${format(waiting)} you already paid is waiting to be confirmed.`
          : `You only owe ${format(owed)} in this ${where}.`,
      );
    }

    const owedToThem = Math.max(0, nets.get(toUser) ?? 0);
    const onItsWay = sum(pending.filter((s) => s.toUser === toUser));
    if (amount > owedToThem - onItsWay + ROUNDING_TOLERANCE) {
      throw new BadRequestException(
        `That person is only owed ${format(Math.max(0, owedToThem - onItsWay))} more in this ${where}.`,
      );
    }
  }

  /** Once everyone is even overall, closes debts that only cancel each other out. */
  private async clearCancelledDebts(scope: MoneyScope): Promise<void> {
    const [nets, waiting] = await Promise.all([
      this.expenseRepository.getNetBalances(scope),
      this.settlementRepository.findPending(scope),
    ]);
    // A payment still on its way needs its debt to be there when it is confirmed
    if (waiting.length > 0) return;
    if ([...nets.values()].every((net) => Math.abs(net) <= ROUNDING_TOLERANCE)) {
      await this.expenseRepository.settleAllSplits(scope);
    }
  }

  // Cascade split settlement:
  // 1. Settle fromUser's splits: what they owe toUser first, then the rest, oldest first
  // 2. For each non-toUser creditor that received credit, cascade-settle their own debts
  // 3. Cascade toUser's excess (physical payment minus directly matched splits)
  private async markSplitsAsSettled(
    scope: MoneyScope,
    fromUser: string,
    toUser: string,
    amount: number,
  ): Promise<void> {
    const owed = await this.expenseRepository.getUnsettledObligationSplits(scope, fromUser);
    const splits = [
      ...owed.filter((s) => s.paidBy === toUser),
      ...owed.filter((s) => s.paidBy !== toUser),
    ];
    let remaining = amount;
    const creditorCredits = new Map<string, number>();

    for (const split of splits) {
      if (remaining < 0.01) break;
      const splitRemaining = parseFloat(split.amountRemaining);
      const toSettle = Math.min(splitRemaining, remaining);
      if (splitRemaining - toSettle < 0.01) {
        await this.expenseRepository.markSplitSettled(split.id);
      } else {
        await this.expenseRepository.partiallySettleSplit(split.id, toSettle);
      }
      if (split.paidBy) {
        creditorCredits.set(split.paidBy, (creditorCredits.get(split.paidBy) ?? 0) + toSettle);
      }
      remaining -= toSettle;
    }

    // Cascade credits to non-toUser creditors (their debts can be settled with the received credit)
    for (const [creditor, creditAmount] of creditorCredits) {
      if (creditor !== toUser) {
        await this.cascadeCredit(scope, creditor, creditAmount);
      }
    }

    // Cascade toUser's excess (money toUser physically received beyond what they're directly owed)
    const toUserDirect = creditorCredits.get(toUser) ?? 0;
    const excess = amount - toUserDirect;
    if (excess > 0.01) {
      await this.cascadeCredit(scope, toUser, excess);
    }
  }

  // Recursively settle a user's oldest debts using credit they received, propagating further credits.
  // Terminates naturally when splits are exhausted or amount falls below the threshold.
  private async cascadeCredit(scope: MoneyScope, userId: string, amount: number): Promise<void> {
    if (amount < 0.01) return;

    const splits = await this.expenseRepository.getUnsettledObligationSplits(scope, userId);
    if (splits.length === 0) return;

    let remaining = amount;
    const newCredits = new Map<string, number>();

    for (const split of splits) {
      if (remaining < 0.01) break;
      const splitRemaining = parseFloat(split.amountRemaining);
      const toSettle = Math.min(splitRemaining, remaining);
      if (splitRemaining - toSettle < 0.01) {
        await this.expenseRepository.markSplitSettled(split.id);
      } else {
        await this.expenseRepository.partiallySettleSplit(split.id, toSettle);
      }
      if (split.paidBy) {
        newCredits.set(split.paidBy, (newCredits.get(split.paidBy) ?? 0) + toSettle);
      }
      remaining -= toSettle;
    }

    for (const [creditor, creditAmount] of newCredits) {
      await this.cascadeCredit(scope, creditor, creditAmount);
    }
  }
}

/** A payment covers either one tab or, when it has none, its whole group. */
function scopeOf({ poolId, groupId }: ISettlement): MoneyScope | null {
  if (poolId) return { poolId };
  return groupId ? { groupId } : null;
}

export default SettlementService;
