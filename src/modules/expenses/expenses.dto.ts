import { z } from 'zod';
import { RecurrenceFrequency } from './expenses.enum';

export const SplitEntrySchema = z.object({
  userId: z.string().uuid('Each split userId must be a valid UUID'),
  amount: z.coerce.number().positive('Each split amount must be positive'),
});

export const CreateExpenseSchema = z
  .object({
    amount: z.coerce.number().positive('Amount must be positive'),
    description: z.string().max(255).optional(),
    /** Who paid, when it was not the person adding it. */
    paidBy: z.string().uuid('paidBy must be a valid UUID').optional(),
    /** UUID of a category from GET /v1/categories */
    categoryId: z.string().uuid('categoryId must be a valid UUID').optional(),
    isRecurring: z.coerce.boolean().optional().default(false),
    recurrenceFrequency: z.nativeEnum(RecurrenceFrequency).optional(),
    recurrenceEndDate: z
      .string()
      .datetime({ message: 'recurrenceEndDate must be an ISO 8601 date-time string' })
      .optional(),
    /**
     * Optional exact splits. When provided, must cover every member being split
     * and amounts must sum to `amount` (±0.01 tolerance for floating-point).
     * Omit to use equal split among all pool members.
     */
    splits: z.array(SplitEntrySchema).optional(),
  })
  .refine((d) => !d.isRecurring || !!d.recurrenceFrequency, {
    message: 'recurrenceFrequency is required when isRecurring is true',
    path: ['recurrenceFrequency'],
  });

export type CreateExpenseDTO = z.infer<typeof CreateExpenseSchema>;

export const UpdateExpenseSchema = z.object({
  amount: z.number().positive('Amount must be positive').optional(),
  description: z.string().max(255).nullable().optional(),
  categoryId: z.string().uuid('categoryId must be a valid UUID').nullable().optional(),
  paidBy: z.string().uuid('paidBy must be a valid UUID').optional(),
  splits: z.array(SplitEntrySchema).min(1).optional(),
  poolId: z.string().uuid('poolId must be a valid UUID').optional(),
});

export type UpdateExpenseDTO = z.infer<typeof UpdateExpenseSchema>;

/** Changes a repeating bill from the next one on. Anything left out stays as it is. */
export const UpdateRecurrenceSchema = z.object({
  frequency: z.nativeEnum(RecurrenceFrequency).optional(),
  endDate: z.string().datetime().nullable().optional(),
  amount: z.number().positive('Amount must be positive').optional(),
  paidBy: z.string().uuid().optional(),
  description: z.string().max(255).nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  splits: z.array(SplitEntrySchema).min(1).optional(),
});
export type UpdateRecurrenceDTO = z.infer<typeof UpdateRecurrenceSchema>;

export const ExpenseResponseSchema = z.object({
  id: z.string(),
  pool_id: z.string(),
  paid_by: z.string().nullable(),
  created_by: z.string().nullable(),
  amount: z.string(),
  currency: z.string(),
  description: z.string().nullable(),
  category_id: z.string().nullable(),
  category_emoji: z.string().nullable(),
  receipt_url: z.string().nullable(),
  created_at: z.date(),
  is_recurring: z.boolean(),
  recurrence_frequency: z.string().nullable(),
  recurrence_end_date: z.date().nullable(),
  recurrence_parent_id: z.string().nullable(),
  next_occurrence_at: z.date().nullable(),
  /** Set when the next one will differ from this expense. */
  next_bill: z
    .object({
      amount: z.string(),
      paid_by: z.string(),
      description: z.string().nullable(),
      category_id: z.string().nullable(),
      splits: z.array(z.object({ owed_by: z.string(), amount: z.string() })),
    })
    .nullable(),
  splits: z.array(z.any()).optional(),
});
export type ExpenseResponseDTO = z.infer<typeof ExpenseResponseSchema>;
