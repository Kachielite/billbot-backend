import { inject, injectable } from 'tsyringe';
import { and, asc, eq, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import Database from '@/common/lib/database';
import emailService from '@/common/lib/email';
import logger from '@/common/lib/logger';
import { CONSTANTS } from '@/common/configuration/constants';
import {
  BadRequestException,
  ForbiddenException,
  ResourceNotFoundException,
} from '@/common/exception';
import { IGeneralResponse } from '@/common/types/interface';
import { IGroupRepository } from '@/modules/groups/groups.repository';
import { IUserRepository } from '@/modules/users/users.repository';
import { UserSchema } from '@/modules/users/users.schema';
import { BlockSchema, ReportSchema } from './safety.schema';
import { CreateReportDTO } from './safety.dto';
import { buildReportEmail } from './report-email';

/** Blocking people, and telling us about something that should not be here. */
@injectable()
class SafetyService {
  constructor(
    @inject(Database) private db: Database,
    @inject('IGroupRepository') private groupRepository: IGroupRepository,
    @inject('IUserRepository') private userRepository: IUserRepository,
  ) {}

  async listBlocked(userId: string): Promise<Array<{ id: string; name: string }>> {
    return this.db.client
      .select({ id: UserSchema.id, name: UserSchema.name })
      .from(BlockSchema)
      .innerJoin(UserSchema, eq(BlockSchema.blockedId, UserSchema.id))
      .where(eq(BlockSchema.blockerId, userId))
      .orderBy(asc(BlockSchema.createdAt));
  }

  async block(userId: string, other: string): Promise<IGeneralResponse<null>> {
    if (userId === other) throw new BadRequestException('You can’t block yourself.');
    const { rows } = await this.db.client.execute(
      sql`SELECT 1 FROM group_members a JOIN group_members b ON a.group_id = b.group_id
        WHERE a.user_id = ${userId} AND b.user_id = ${other}
        UNION ALL SELECT 1 FROM notifications
        WHERE user_id = ${userId} AND type = 'invite.received' AND metadata->>'invited_by' = ${other}
        LIMIT 1`,
    );
    if (rows.length === 0) throw new ResourceNotFoundException('Person not found.');
    await this.db.client
      .insert(BlockSchema)
      .values({ blockerId: userId, blockedId: other })
      .onConflictDoNothing();
    logger.info(`User ${userId} blocked ${other}`);
    return { success: true, message: 'Blocked.', data: null };
  }

  async unblock(userId: string, other: string): Promise<IGeneralResponse<null>> {
    await this.db.client
      .delete(BlockSchema)
      .where(and(eq(BlockSchema.blockerId, userId), eq(BlockSchema.blockedId, other)));
    return { success: true, message: 'Unblocked.', data: null };
  }

  async report(userId: string, data: CreateReportDTO): Promise<IGeneralResponse<null>> {
    const { groupId, expenseId } = data;
    if (!(await this.groupRepository.getMember(groupId, userId))) {
      throw new ForbiddenException('You are not a member of this group.');
    }
    let expense = 'None';
    let isTheirs = false;
    if (expenseId) {
      const { rows } = await this.db.client.execute(
        sql`SELECT e.description, e.receipt_url, e.paid_by, e.created_by FROM expenses e
          JOIN expense_pools p ON p.id = e.pool_id
          WHERE e.id = ${expenseId} AND p.group_id = ${groupId}`,
      );
      if (rows.length === 0) throw new ResourceNotFoundException('Expense not found.');
      // Kept in the email, since the expense could be deleted before anyone looks
      const row = rows[0] as Record<string, string | null>;
      const { description, receipt_url } = row;
      isTheirs = [row.paid_by, row.created_by].includes(data.userId);
      expense = [description ?? 'No name', receipt_url, expenseId].filter(Boolean).join('\n');
    }

    // Someone may have left the group, but what they added is still there to report
    if (!isTheirs && !(await this.groupRepository.getMember(groupId, data.userId))) {
      throw new ResourceNotFoundException('That person isn’t in this group.');
    }

    const id = uuidv4();
    await this.db.client.insert(ReportSchema).values({ id, reporterId: userId, ...data });
    logger.info(`Report ${id} saved`);

    const [person, group] = await Promise.all([
      this.userRepository.findById(data.userId),
      this.groupRepository.findById(groupId),
    ]);
    emailService
      .sendHtml(
        CONSTANTS.SUPPORT_EMAIL,
        `Report: ${data.reason}`,
        buildReportEmail([
          ['Reason', data.reason],
          ['Details', data.details || 'None'],
          ['About', `${person?.name ?? ''}\n${data.userId}`],
          ['Group', `${group?.name ?? ''}\n${groupId}`],
          ['Expense', expense],
          ['Sent by', userId],
          ['Report', id],
        ]),
      )
      .catch(() => {});
    return { success: true, message: 'Report sent.', data: null };
  }
}

export default SafetyService;
