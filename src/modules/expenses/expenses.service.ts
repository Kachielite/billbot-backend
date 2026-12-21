import { inject, injectable } from 'tsyringe';
import { v4 as uuidv4 } from 'uuid';
import { IExpenseRepository } from './expenses.repository';
import {
  IExpense,
  IExpenseFilter,
  IExpenseSplit,
  INextBill,
  IParsedReceipt,
} from './expenses.interface';
import {
  CreateExpenseDTO,
  ExpenseResponseDTO,
  UpdateExpenseDTO,
  UpdateRecurrenceDTO,
} from './expenses.dto';
import { RecurrenceFrequency } from './expenses.enum';
import { IPagination, IGeneralResponse } from '@/common/types/interface';
import { IPoolRepository } from '@/modules/pools/pools.repository';
import { ICategoryRepository } from '@/modules/categories/categories.repository';
import { IUserRepository } from '@/modules/users/users.repository';
import { WebhookDispatcher } from '@/modules/webhooks/webhooks.dispatcher';
import { IActivityRepository } from '@/modules/activities/activities.repository';
import NotificationService, {
  INotificationService,
} from '@/modules/notifications/notifications.service';
import { uploadFile } from '@/common/lib/storage';
import { parseReceipt } from '@/common/lib/ai-parser';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerException,
  ResourceNotFoundException,
} from '@/common/exception';
import logger from '@/common/lib/logger';
import Database from '@/common/lib/database';
import { ROUNDING_TOLERANCE, splitEqually } from '@/common/utils/money';
import { isTabForMonth, nameForMonth } from '@/common/utils/month-tab';
import { IGroupRepository } from '@/modules/groups/groups.repository';
import { formatMoney, getCurrencySymbol } from '@/common/utils/currency';

export interface IExpenseService {
  createExpense(
    poolId: string,
    userId: string,
    data: CreateExpenseDTO,
    file?: Express.Multer.File,
  ): Promise<ExpenseResponseDTO>;
  /** Adds an expense to the group's tab for this month, opening that tab if needed. */
  createGroupExpense(
    groupId: string,
    userId: string,
    data: CreateExpenseDTO,
    file?: Express.Multer.File,
  ): Promise<ExpenseResponseDTO>;
  updateExpense(
    expenseId: string,
    userId: string,
    data: UpdateExpenseDTO,
  ): Promise<ExpenseResponseDTO>;
  parseReceipt(file: Express.Multer.File): Promise<{
    parsed: (Omit<IParsedReceipt, 'category'> & { category_id: string | null }) | null;
    receipt_url: string;
  }>;
  listExpenses(
    poolId: string,
    userId: string,
    page: number,
    limit: number,
    filter?: IExpenseFilter,
  ): Promise<IPagination<ExpenseResponseDTO>>;
  getExpense(
    expenseId: string,
    userId: string,
  ): Promise<ExpenseResponseDTO & { splits: unknown[] }>;
  deleteExpense(expenseId: string, userId: string): Promise<{ success: boolean; message: string }>;
  cancelRecurrence(expenseId: string, userId: string): Promise<IGeneralResponse<null>>;
  updateRecurrence(
    expenseId: string,
    userId: string,
    data: UpdateRecurrenceDTO,
  ): Promise<ExpenseResponseDTO>;
  listUpcomingExpenses(
    userId: string,
    page: number,
    limit: number,
  ): Promise<IPagination<ExpenseResponseDTO>>;
  listExpensesByGroup(
    groupId: string,
    userId: string,
    page: number,
    limit: number,
    filter?: IExpenseFilter,
  ): Promise<IPagination<ExpenseResponseDTO>>;
}

@injectable()
class ExpenseService implements IExpenseService {
  constructor(
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject('IPoolRepository') private poolRepository: IPoolRepository,
    @inject('ICategoryRepository') private categoryRepository: ICategoryRepository,
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject(WebhookDispatcher) private webhookDispatcher: WebhookDispatcher,
    @inject('IActivityRepository') private activityRepository: IActivityRepository,
    @inject(NotificationService) private notificationService: INotificationService,
    @inject('IGroupRepository') private groupRepository: IGroupRepository,
    @inject(Database) private db: Database,
  ) {}

  async createExpense(
    poolId: string,
    userId: string,
    data: CreateExpenseDTO,
    file?: Express.Multer.File,
  ): Promise<ExpenseResponseDTO> {
    logger.info(`Creating expense in pool ${poolId} by user ${userId}, amount: ${data.amount}`);
    try {
      const pool = await this.poolRepository.findById(poolId);
      if (!pool) {
        logger.warn(`Pool not found: ${poolId}`);
        throw new ResourceNotFoundException('Pool not found.');
      }

      const member = await this.poolRepository.getMember(poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const group = await this.groupRepository.findById(pool.groupId);
      const currency = group?.currency ?? 'NGN';

      // Validate categoryId if provided
      let category: { id: string; name: string; emoji: string } | null = null;
      if (data.categoryId) {
        category = await this.categoryRepository.findById(data.categoryId);
        if (!category) {
          logger.warn(`Invalid categoryId: ${data.categoryId}`);
          throw new BadRequestException('Invalid categoryId — category not found.');
        }
      }

      // Work out the shares before saving anything, so a bad split leaves nothing behind
      const members = await this.poolRepository.getMembers(poolId);
      const memberIds = members.map((m) => m.userId);
      const paidBy = data.paidBy ?? userId;
      if (!memberIds.includes(paidBy)) {
        throw new BadRequestException('Whoever paid must be a member of the tab.');
      }
      const shares = data.splits?.length
        ? checkSplits(data.splits, data.amount, memberIds)
        : splitEqually(data.amount, memberIds, paidBy);

      // Upload receipt if provided (non-blocking if parse fails)
      let receiptUrl: string | null = null;
      if (file) {
        logger.info(`Uploading receipt for expense in pool ${poolId}`);
        const path = `receipts/${poolId}/${uuidv4()}-${file.originalname}`;
        receiptUrl = await uploadFile('billbot/receipts', path, file.buffer, file.mimetype);
        logger.info(`Receipt uploaded successfully`);
      }

      const now = new Date();
      const nextOccurrenceAt =
        data.isRecurring && data.recurrenceFrequency
          ? computeNextOccurrence(now, data.recurrenceFrequency as RecurrenceFrequency)
          : null;

      const expense = await this.db.transaction(async () => {
        await this.poolRepository.lock(poolId);
        return this.expenseRepository.createWithShares(
          {
            id: uuidv4(),
            poolId,
            paidBy,
            createdBy: userId,
            amount: data.amount.toString(),
            currency,
            description: data.description ?? null,
            categoryId: data.categoryId ?? null,
            receiptUrl,
            isRecurring: data.isRecurring ?? false,
            recurrenceFrequency: data.recurrenceFrequency ?? null,
            recurrenceEndDate: data.recurrenceEndDate ? new Date(data.recurrenceEndDate) : null,
            recurrenceParentId: null,
            nextOccurrenceAt,
          },
          shares,
        );
      });

      this.webhookDispatcher.dispatch(pool.groupId, 'expense.created', {
        expense_id: expense.id,
        pool_id: poolId,
        amount: data.amount,
      });
      this.logActivity(userId, poolId, 'expense.created', {
        expense_id: expense.id,
        amount: data.amount,
        currency,
        description: data.description ?? null,
        category: category ? { id: category.id, name: category.name, emoji: category.emoji } : null,
      });

      // Notify all pool members except the creator
      const nameOf = (id: string) => members.find((m) => m.userId === id)?.name ?? 'Someone';
      const paidNote = paidBy === userId ? '' : ` paid by ${nameOf(paidBy)}`;
      for (const m of members) {
        if (m.userId === userId) continue;
        this.notificationService
          .notify(
            m.userId,
            'expense.created',
            `New expense in ${pool.name}`,
            `${nameOf(userId)} added a ${formatMoney(currency, data.amount)} expense${paidNote}${data.description ? `: ${data.description}` : ''}.`,
            {
              expense_id: expense.id,
              pool_id: poolId,
              group_id: pool.groupId,
              amount: data.amount.toString(),
              currency,
              description: data.description ?? null,
            },
            userId,
          )
          .catch(() => {});
      }

      logger.info(`Expense ${expense.id} created successfully in pool ${poolId}`);
      return this.mapToDTO(expense, category?.emoji ?? null);
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error creating expense: ${error}`);
      throw new InternalServerException('Failed to create expense.');
    }
  }

  async createGroupExpense(
    groupId: string,
    userId: string,
    data: CreateExpenseDTO,
    file?: Express.Multer.File,
  ): Promise<ExpenseResponseDTO> {
    if (!(await this.groupRepository.getMember(groupId, userId))) {
      throw new ForbiddenException('You are not a member of this group.');
    }
    const people = (await this.groupRepository.getMembersForGroups([groupId])).get(groupId) ?? [];
    const ids = people.map((p) => p.user_id);
    const paidBy = data.paidBy ?? userId;
    if (!ids.includes(paidBy)) {
      throw new BadRequestException('Whoever paid must be a member of the group.');
    }
    const shares = data.splits?.length
      ? checkSplits(data.splits, data.amount, ids)
      : splitEqually(data.amount, ids, paidBy);
    const poolId = await this.openMonthTab(groupId, userId, ids);
    const splits = shares.map((s) => ({ userId: s.userId, amount: parseFloat(s.amount) }));
    return this.createExpense(poolId, userId, { ...data, splits }, file);
  }

  /** Finds this month's tab, or creates it, and makes sure everyone in the group is in it. */
  private openMonthTab(groupId: string, userId: string, memberIds: string[]): Promise<string> {
    return this.db.transaction(async () => {
      await this.poolRepository.lockGroup(groupId);
      const now = new Date();
      const { pools } = await this.poolRepository.findByGroup(groupId, 1000, 0);
      const tab =
        pools.find((p) => isTabForMonth(p, now)) ??
        (await this.poolRepository.create({
          id: uuidv4(),
          groupId,
          name: nameForMonth(pools, now),
          createdBy: userId,
        }));
      const already = (await this.poolRepository.getMembers(tab.id)).map((m) => m.userId);
      for (const id of memberIds.filter((m) => !already.includes(m))) {
        await this.poolRepository.addMember(tab.id, id);
      }
      return tab.id;
    });
  }

  async updateExpense(
    expenseId: string,
    userId: string,
    data: UpdateExpenseDTO,
  ): Promise<ExpenseResponseDTO> {
    logger.info(`Update expense ${expenseId} requested by user ${userId}`);
    const found = await this.expenseRepository.findById(expenseId);
    if (!found) throw new ResourceNotFoundException('Expense not found.');
    this.assertCanChange(found, userId);

    const category = data.categoryId
      ? await this.categoryRepository.findById(data.categoryId)
      : null;
    if (data.categoryId && !category) {
      throw new BadRequestException('Invalid categoryId — category not found.');
    }

    const updated = await this.db.transaction(async () => {
      const home = await this.poolRepository.findById(found.poolId);
      if (data.poolId && home) await this.poolRepository.lockGroup(home.groupId);
      else await this.poolRepository.lock(found.poolId);
      const expense = await this.expenseRepository.findById(expenseId);
      if (!expense) throw new ResourceNotFoundException('Expense not found.');

      const amount = data.amount ?? parseFloat(expense.amount);
      const paidBy = data.paidBy ?? (expense.paidBy as string);
      const moneyChanged =
        amount !== parseFloat(expense.amount) || paidBy !== expense.paidBy || !!data.splits;
      if (moneyChanged) {
        const shares = await this.newShares(expense, amount, paidBy, data.splits);
        await this.expenseRepository.replaceShares(expenseId, paidBy, shares);
      }
      const isMoving = !!data.poolId && data.poolId !== expense.poolId;
      if (isMoving) await this.checkMove(expense, data.poolId as string, userId);
      return this.expenseRepository.update(expenseId, {
        amount: amount.toString(),
        paidBy,
        ...(isMoving && { poolId: data.poolId }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
      });
    });

    const pool = await this.poolRepository.findById(updated.poolId);
    if (pool) {
      this.webhookDispatcher.dispatch(pool.groupId, 'expense.updated', {
        expense_id: expenseId,
        pool_id: updated.poolId,
      });
    }
    this.logActivity(userId, updated.poolId, 'expense.updated', {
      expense_id: expenseId,
      amount: updated.amount,
      currency: updated.currency,
      description: updated.description,
    });
    const emojis = await this.buildCategoryEmojiMap([updated]);
    return this.mapToDTO(updated, updated.categoryId ? emojis.get(updated.categoryId) : null);
  }

  /** The shares after a change, refusing if money has already moved because of this expense. */
  /** Debts are counted across the group, so a move never changes what anyone owes. */
  private async checkMove(expense: IExpense, poolId: string, userId: string): Promise<void> {
    const [from, to] = await Promise.all([
      this.poolRepository.findById(expense.poolId),
      this.poolRepository.findById(poolId),
    ]);
    if (!from || !to || from.groupId !== to.groupId) {
      throw new BadRequestException('Pick a folder in the same group.');
    }
    if (await this.expenseRepository.hasPaymentsWaiting(from.groupId, from.id)) {
      throw new BadRequestException(
        'A payment for this folder is waiting to be confirmed. Sort that out first.',
      );
    }
    const inFolder = new Set((await this.poolRepository.getMembers(poolId)).map((m) => m.userId));
    if (!inFolder.has(userId)) throw new ForbiddenException('You aren’t in that folder.');
    const shares = await this.expenseRepository.getSplitsByExpense(expense.id);
    const needed = [expense.paidBy, ...shares.map((s) => s.owedBy)];
    const missing = needed.find((id): id is string => !!id && !inFolder.has(id));
    if (missing) {
      const person = await this.userRepository.findById(missing);
      throw new BadRequestException(`${person?.name ?? 'Someone'} isn’t in that folder.`);
    }
  }

  private async newShares(
    expense: IExpense,
    amount: number,
    paidBy: string,
    splits?: UpdateExpenseDTO['splits'],
  ): Promise<Array<{ userId: string; amount: string }>> {
    const pool = await this.poolRepository.findById(expense.poolId);
    if (pool && (await this.expenseRepository.hasPaymentsWaiting(pool.groupId))) {
      throw new BadRequestException(
        'A payment in this group is waiting to be confirmed. Sort that out first.',
      );
    }
    const current = await this.expenseRepository.getSplitsByExpense(expense.id);
    if (current.some((s) => s.owedBy !== expense.paidBy && parseFloat(s.amountSettled) > 0)) {
      throw new BadRequestException(
        'Someone has already paid towards this, so the amount can’t change.',
      );
    }

    const memberIds = (await this.poolRepository.getMembers(expense.poolId)).map((m) => m.userId);
    if (!memberIds.includes(paidBy)) {
      throw new BadRequestException('Whoever paid must be a member of the tab.');
    }
    if (splits) return checkSplits(splits, amount, memberIds);

    const amounts = current.map((s) => parseFloat(s.amount));
    if (amount === parseFloat(expense.amount)) {
      return current.map((s) => ({ userId: s.owedBy as string, amount: s.amount }));
    }
    if (Math.max(...amounts) - Math.min(...amounts) > ROUNDING_TOLERANCE) {
      throw new BadRequestException('Say how to split the new amount.');
    }
    return splitEqually(
      amount,
      current.map((s) => s.owedBy as string),
      paidBy,
    );
  }

  private assertCanChange(expense: IExpense, userId: string): void {
    if (expense.paidBy !== userId && expense.createdBy !== userId) {
      throw new ForbiddenException('Only whoever paid or added this can change it.');
    }
  }

  async parseReceipt(file: Express.Multer.File): Promise<{
    parsed: (Omit<IParsedReceipt, 'category'> & { category_id: string | null }) | null;
    receipt_url: string;
  }> {
    logger.info(`Receipt parse request received for file: ${file.originalname}`);
    // Always store the image first — parsing is non-blocking
    const path = `receipts/parse/${uuidv4()}-${file.originalname}`;
    let receiptUrl = '';
    try {
      receiptUrl = await uploadFile('billbot/receipts', path, file.buffer, file.mimetype);
      logger.info(`Receipt uploaded for parsing: ${receiptUrl}`);
    } catch (err) {
      logger.warn(`Receipt upload failed during parse: ${err}`);
    }

    // Attempt AI parse — never fail the request if this fails
    const parsed = await parseReceipt(file.buffer, file.mimetype);
    logger.info(`Receipt parse ${parsed ? 'succeeded' : 'returned no result'}`);

    if (!parsed) return { parsed: null, receipt_url: receiptUrl };

    const { category, ...rest } = parsed;
    let categoryId: string | null = null;
    if (category) {
      const found = await this.categoryRepository.findBySlug(category);
      categoryId = found?.id ?? null;
    }

    return { parsed: { ...rest, category_id: categoryId }, receipt_url: receiptUrl };
  }

  async listExpenses(
    poolId: string,
    userId: string,
    page: number,
    limit: number,
    filter?: IExpenseFilter,
  ): Promise<IPagination<ExpenseResponseDTO>> {
    logger.info(
      `Listing expenses for pool ${poolId}, page ${page}, limit ${limit}, requested by user ${userId}`,
    );
    try {
      const member = await this.poolRepository.getMember(poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const offset = (page - 1) * limit;
      const { expenses, total } = await this.expenseRepository.findByPool(
        poolId,
        limit,
        offset,
        filter,
      );

      logger.info(`Returning ${expenses.length} of ${total} expense(s) for pool ${poolId}`);
      const expenseIds = expenses.map((e) => e.id);
      const [emojiMap, allSplits] = await Promise.all([
        this.buildCategoryEmojiMap(expenses),
        this.expenseRepository.getSplitsByExpenseIds(expenseIds),
      ]);
      const splitsMap = new Map<string, IExpenseSplit[]>();
      for (const s of allSplits)
        splitsMap.set(s.expenseId, [...(splitsMap.get(s.expenseId) ?? []), s]);
      return {
        page,
        limit,
        total_items: total,
        pages: Math.ceil(total / limit),
        items: expenses.map((e) => ({
          ...this.mapToDTO(e, e.categoryId ? emojiMap.get(e.categoryId) : null),
          splits: splitsMap.get(e.id) ?? [],
        })),
      };
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      logger.error(`Error listing expenses: ${error}`);
      throw new InternalServerException('Failed to list expenses.');
    }
  }

  async getExpense(
    expenseId: string,
    userId: string,
  ): Promise<ExpenseResponseDTO & { splits: unknown[] }> {
    logger.info(`Fetching expense ${expenseId}, requested by user ${userId}`);
    try {
      const expense = await this.expenseRepository.findById(expenseId);
      if (!expense) {
        logger.warn(`Expense not found: ${expenseId}`);
        throw new ResourceNotFoundException('Expense not found.');
      }

      const member = await this.poolRepository.getMember(expense.poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${expense.poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const [splits, category] = await Promise.all([
        this.expenseRepository.getSplitsByExpense(expenseId),
        expense.categoryId ? this.categoryRepository.findById(expense.categoryId) : null,
      ]);

      const owedByIds = [...new Set(splits.map((s) => s.owedBy).filter(Boolean))] as string[];
      const users = await this.userRepository.findByIds(owedByIds);
      const userMap = new Map(users.map((u) => [u.id, u]));

      const enrichedSplits = splits.map((s) => {
        const user = s.owedBy ? userMap.get(s.owedBy) : null;
        return { ...s, name: user?.name ?? null, avatar_url: user?.avatarUrl ?? null };
      });

      logger.info(`Expense ${expenseId} fetched with ${splits.length} split(s)`);
      return { ...this.mapToDTO(expense, category?.emoji ?? null), splits: enrichedSplits };
    } catch (error) {
      if (error instanceof ResourceNotFoundException || error instanceof ForbiddenException)
        throw error;
      logger.error(`Error fetching expense: ${error}`);
      throw new InternalServerException('Failed to fetch expense.');
    }
  }

  async deleteExpense(
    expenseId: string,
    userId: string,
  ): Promise<{ success: boolean; message: string }> {
    logger.info(`Delete expense ${expenseId} requested by user ${userId}`);
    try {
      const expense = await this.expenseRepository.findById(expenseId);
      if (!expense) {
        logger.warn(`Expense not found: ${expenseId}`);
        throw new ResourceNotFoundException('Expense not found.');
      }

      const member = await this.poolRepository.getMember(expense.poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${expense.poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      this.assertCanChange(expense, userId);

      const pool = await this.poolRepository.findById(expense.poolId);
      await this.expenseRepository.delete(expenseId);

      if (pool) {
        this.webhookDispatcher.dispatch(pool.groupId, 'expense.deleted', {
          expense_id: expenseId,
          pool_id: expense.poolId,
        });
        this.logActivity(userId, expense.poolId, 'expense.deleted', {
          expense_id: expenseId,
          description: expense.description,
          amount: expense.amount,
        });
      }

      logger.info(`Expense ${expenseId} deleted successfully by user ${userId}`);
      return { success: true, message: 'Expense deleted successfully.' };
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error deleting expense: ${error}`);
      throw new InternalServerException('Failed to delete expense.');
    }
  }

  async cancelRecurrence(expenseId: string, userId: string): Promise<IGeneralResponse<null>> {
    logger.info(`Cancel recurrence for expense ${expenseId} requested by user ${userId}`);
    try {
      const expense = await this.expenseRepository.findById(expenseId);
      if (!expense) {
        logger.warn(`Expense not found: ${expenseId}`);
        throw new ResourceNotFoundException('Expense not found.');
      }

      await this.assertCanChangeBill(expense, userId);

      if (!expense.isRecurring) {
        logger.warn(`Expense ${expenseId} is not recurring — cannot cancel`);
        throw new BadRequestException('This expense is not set as recurring.');
      }

      await this.expenseRepository.updateRecurring(expenseId, {
        isRecurring: false,
        nextOccurrenceAt: null,
      });

      logger.info(`Recurring schedule cancelled for expense ${expenseId}`);
      return {
        success: true,
        message: 'Recurring schedule cancelled. No further instances will be generated.',
        data: null,
      };
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      logger.error(`Error cancelling recurrence: ${error}`);
      throw new InternalServerException('Failed to cancel recurring expense.');
    }
  }

  async updateRecurrence(
    expenseId: string,
    userId: string,
    data: UpdateRecurrenceDTO,
  ): Promise<ExpenseResponseDTO> {
    logger.info(`Change recurrence of expense ${expenseId} requested by user ${userId}`);
    const found = await this.expenseRepository.findById(expenseId);
    if (!found) throw new ResourceNotFoundException('Expense not found.');
    await this.assertCanChangeBill(found, userId);
    if (data.categoryId && !(await this.categoryRepository.findById(data.categoryId))) {
      throw new BadRequestException('Invalid categoryId — category not found.');
    }

    const changed = await this.db.transaction(async () => {
      // The scheduler takes the same lock, so a bill can't be made halfway through a change
      await this.poolRepository.lock(found.poolId);
      const bill = await this.expenseRepository.findById(expenseId);
      if (!bill?.isRecurring || !bill.nextOccurrenceAt) {
        throw new BadRequestException('This expense is not set as recurring.');
      }

      const often = data.frequency ?? (bill.recurrenceFrequency as RecurrenceFrequency);
      const nextAt =
        often === bill.recurrenceFrequency
          ? bill.nextOccurrenceAt
          : nextAfterNow(bill.createdAt, often);
      const endDate =
        data.endDate === undefined
          ? bill.recurrenceEndDate
          : data.endDate && new Date(data.endDate);
      if (endDate && endDate < nextAt) {
        throw new BadRequestException('It would end before the next one. Pick a later end date.');
      }

      await this.expenseRepository.updateRecurring(expenseId, {
        recurrenceFrequency: often,
        recurrenceEndDate: endDate || null,
        nextOccurrenceAt: nextAt,
        nextBill: await this.nextBill(bill, data),
      });
      return (await this.expenseRepository.findById(expenseId)) as IExpense;
    });
    const emojis = await this.buildCategoryEmojiMap([changed]);
    return this.mapToDTO(changed, changed.categoryId ? emojis.get(changed.categoryId) : null);
  }

  /** What the next bill will be, or null while nothing but its timing has changed. */
  private async nextBill(bill: IExpense, data: UpdateRecurrenceDTO): Promise<INextBill | null> {
    const { amount, paidBy, description, categoryId, splits } = data;
    if ([amount, paidBy, description, categoryId, splits].every((v) => v === undefined)) {
      return bill.nextBill;
    }
    const now = bill.nextBill ?? {
      amount: bill.amount,
      paidBy: bill.paidBy as string,
      description: bill.description,
      categoryId: bill.categoryId,
      splits: (await this.expenseRepository.getSplitsByExpense(bill.id)).map((s) => ({
        userId: s.owedBy as string,
        amount: s.amount,
      })),
    };
    const next = {
      ...now,
      amount: (amount ?? parseFloat(now.amount)).toFixed(2),
      paidBy: paidBy ?? now.paidBy,
      description: description === undefined ? now.description : description,
      categoryId: categoryId === undefined ? now.categoryId : categoryId,
      at: new Date().toISOString(),
    };

    const pool = await this.poolRepository.findById(bill.poolId);
    const groupId = pool?.groupId as string;
    const people = (await this.groupRepository.getMembersForGroups([groupId])).get(groupId) ?? [];
    const ids = people.map((p) => p.user_id);
    if (!ids.includes(next.paidBy)) {
      throw new BadRequestException('Whoever pays must be a member of the group.');
    }
    if (splits) {
      return { ...next, splits: checkSplits(splits, parseFloat(next.amount), ids) };
    }
    if (next.amount !== now.amount) {
      const amounts = now.splits.map((s) => parseFloat(s.amount));
      if (Math.max(...amounts) - Math.min(...amounts) > ROUNDING_TOLERANCE) {
        throw new BadRequestException('Say how to split the new amount.');
      }
      const sharers = now.splits.map((s) => s.userId);
      return { ...next, splits: splitEqually(parseFloat(next.amount), sharers, next.paidBy) };
    }
    return next;
  }

  /** Whoever paid or added a bill can change it, and so can whoever runs the group. */
  private async assertCanChangeBill(expense: IExpense, userId: string): Promise<void> {
    const pool = await this.poolRepository.findById(expense.poolId);
    const member = pool && (await this.groupRepository.getMember(pool.groupId, userId));
    if (!member) throw new ForbiddenException('You are not a member of this group.');
    if (member.role !== 'admin') this.assertCanChange(expense, userId);
  }

  async listUpcomingExpenses(
    userId: string,
    page: number,
    limit: number,
  ): Promise<IPagination<ExpenseResponseDTO>> {
    logger.info(
      `Listing upcoming recurring expenses for user ${userId}, page ${page}, limit ${limit}`,
    );
    try {
      const offset = (page - 1) * limit;
      const { expenses, total } = await this.expenseRepository.findUpcomingRecurringForUser(
        userId,
        limit,
        offset,
      );

      logger.info(`Found ${total} upcoming recurring expense(s) for user ${userId}`);
      const expenseIds = expenses.map((e) => e.id);
      const [emojiMap, allSplits] = await Promise.all([
        this.buildCategoryEmojiMap(expenses),
        this.expenseRepository.getSplitsByExpenseIds(expenseIds),
      ]);
      const splitsMap = new Map<string, IExpenseSplit[]>();
      for (const s of allSplits)
        splitsMap.set(s.expenseId, [...(splitsMap.get(s.expenseId) ?? []), s]);
      return {
        page,
        limit,
        total_items: total,
        pages: Math.ceil(total / limit),
        items: expenses.map((e) => ({
          ...this.mapToDTO(e, e.categoryId ? emojiMap.get(e.categoryId) : null),
          splits: splitsMap.get(e.id) ?? [],
        })),
      };
    } catch (error) {
      logger.error(`Error listing upcoming expenses for user ${userId}: ${error}`);
      throw new InternalServerException('Failed to list upcoming expenses.');
    }
  }

  async listExpensesByGroup(
    groupId: string,
    userId: string,
    page: number,
    limit: number,
    filter?: IExpenseFilter,
  ): Promise<IPagination<ExpenseResponseDTO>> {
    logger.info(`Listing expenses for group ${groupId}, requested by user ${userId}`);
    try {
      const member = await this.groupRepository.getMember(groupId, userId);
      if (!member) throw new ForbiddenException('You are not a member of this group.');

      const offset = (page - 1) * limit;
      const { expenses, total } = await this.expenseRepository.findByGroup(
        groupId,
        limit,
        offset,
        filter,
      );
      logger.info(`Found ${total} expense(s) for group ${groupId}`);
      const expenseIds = expenses.map((e) => e.id);
      const [emojiMap, allSplits] = await Promise.all([
        this.buildCategoryEmojiMap(expenses),
        this.expenseRepository.getSplitsByExpenseIds(expenseIds),
      ]);
      const splitsMap = new Map<string, IExpenseSplit[]>();
      for (const s of allSplits)
        splitsMap.set(s.expenseId, [...(splitsMap.get(s.expenseId) ?? []), s]);
      return {
        page,
        limit,
        total_items: total,
        pages: Math.ceil(total / limit),
        items: expenses.map((e) => ({
          ...this.mapToDTO(e, e.categoryId ? emojiMap.get(e.categoryId) : null),
          splits: splitsMap.get(e.id) ?? [],
        })),
      };
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      logger.error(`Error listing expenses for group ${groupId}: ${error}`);
      throw new InternalServerException('Failed to list expenses.');
    }
  }

  private logActivity(
    actorId: string,
    poolId: string,
    type: string,
    metadata: Record<string, unknown>,
  ): void {
    this.activityRepository
      .create({ id: uuidv4(), actorId, poolId, type, metadata })
      .catch((err: unknown) => logger.warn(`Failed to log activity (${type}): ${err}`));
  }

  private async buildCategoryEmojiMap(expenses: IExpense[]): Promise<Map<string, string>> {
    const ids = [...new Set(expenses.map((e) => e.categoryId).filter(Boolean))] as string[];
    if (ids.length === 0) return new Map();
    const categories = await this.categoryRepository.findAll();
    return new Map(categories.filter((c) => ids.includes(c.id)).map((c) => [c.id, c.emoji]));
  }

  private mapToDTO(expense: IExpense, categoryEmoji?: string | null): ExpenseResponseDTO {
    return {
      id: expense.id,
      pool_id: expense.poolId,
      paid_by: expense.paidBy,
      created_by: expense.createdBy,
      amount: expense.amount,
      currency: getCurrencySymbol(expense.currency),
      description: expense.description,
      category_id: expense.categoryId,
      category_emoji: categoryEmoji ?? null,
      receipt_url: expense.receiptUrl,
      created_at: expense.createdAt,
      is_recurring: expense.isRecurring,
      recurrence_frequency: expense.recurrenceFrequency,
      recurrence_end_date: expense.recurrenceEndDate,
      recurrence_parent_id: expense.recurrenceParentId,
      next_occurrence_at: expense.nextOccurrenceAt,
      next_bill: expense.nextBill && {
        amount: expense.nextBill.amount,
        paid_by: expense.nextBill.paidBy,
        description: expense.nextBill.description,
        category_id: expense.nextBill.categoryId,
        splits: expense.nextBill.splits.map((s) => ({ owed_by: s.userId, amount: s.amount })),
      },
    };
  }
}

export default ExpenseService;

/** Checks a custom split adds up and only includes people who belong. */
function checkSplits(
  splits: Array<{ userId: string; amount: number }>,
  amount: number,
  memberIds: string[],
): Array<{ userId: string; amount: string }> {
  if (splits.some((s) => !memberIds.includes(s.userId))) {
    throw new BadRequestException('Someone in this split is not a member of the tab.');
  }
  const total = splits.reduce((sum, s) => sum + s.amount, 0);
  if (Math.abs(total - amount) > 0.01) {
    throw new BadRequestException(
      `Split amounts (${total.toFixed(2)}) must sum to the expense total (${amount.toFixed(2)}).`,
    );
  }
  return splits.map((s) => ({ userId: s.userId, amount: s.amount.toFixed(2) }));
}

/** The next time a bill falls due after now, counted from when it was first added. */
function nextAfterNow(start: Date, frequency: RecurrenceFrequency): Date {
  let next = computeNextOccurrence(start, frequency);
  while (next <= new Date()) next = computeNextOccurrence(next, frequency);
  return next;
}

/**
 * Calculates the next occurrence date from a given base date and frequency.
 * Always advances from the base to prevent drift.
 */
export function computeNextOccurrence(from: Date, frequency: RecurrenceFrequency): Date {
  const next = new Date(from);
  switch (frequency) {
    case RecurrenceFrequency.DAILY:
      next.setDate(next.getDate() + 1);
      break;
    case RecurrenceFrequency.WEEKLY:
      next.setDate(next.getDate() + 7);
      break;
    case RecurrenceFrequency.BIWEEKLY:
      next.setDate(next.getDate() + 14);
      break;
    case RecurrenceFrequency.MONTHLY:
      next.setMonth(next.getMonth() + 1);
      break;
    case RecurrenceFrequency.YEARLY:
      next.setFullYear(next.getFullYear() + 1);
      break;
  }
  return next;
}
