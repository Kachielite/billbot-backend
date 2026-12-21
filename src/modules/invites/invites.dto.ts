import { z } from 'zod';
import { Username } from '@/modules/users/username';

export const CreateInviteSchema = z
  .object({
    phone: z.string().optional(),
    email: z.string().email().optional(),
    username: Username.optional(),
  })
  .refine((data) => data.phone || data.email || data.username, {
    message: 'A username, email or phone is required',
  });
export type CreateInviteDTO = z.infer<typeof CreateInviteSchema>;
