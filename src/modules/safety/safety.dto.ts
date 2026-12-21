import { z } from 'zod';

export const BlockUserSchema = z.object({ userId: z.string().uuid() });
export type BlockUserDTO = z.infer<typeof BlockUserSchema>;

export const CreateReportSchema = z.object({
  groupId: z.string().uuid(),
  userId: z.string().uuid(),
  expenseId: z.string().uuid().optional(),
  reason: z.enum(['offensive', 'harassment', 'spam', 'scam', 'other']),
  details: z.string().trim().max(1000).optional(),
});
export type CreateReportDTO = z.infer<typeof CreateReportSchema>;
