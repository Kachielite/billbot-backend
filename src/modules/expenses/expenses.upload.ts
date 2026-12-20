import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { BadRequestException } from '@/common/exception';
import { IAuthenticatedRequest } from '@/common/types/interface';
import { validateImageMagicBytes } from '@/common/utils/file-validator';
import { CreateExpenseDTO, CreateExpenseSchema } from './expenses.dto';

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG, PNG, and WebP images are allowed'));
    }
  },
});

/** Reads an expense form, with or without a receipt photo, and answers with what `create` saves. */
export function receiveExpense(
  req: Request,
  res: Response,
  next: NextFunction,
  create: (userId: string, data: CreateExpenseDTO, file?: Express.Multer.File) => Promise<unknown>,
): void {
  upload.single('receipt')(req, res, async (err) => {
    if (err) return next(new BadRequestException(err.message));
    try {
      if (req.file && !validateImageMagicBytes(req.file.buffer, req.file.mimetype)) {
        return next(new BadRequestException('File content does not match the declared type.'));
      }
      let rawSplits: unknown = undefined;
      if (req.body.splits) {
        try {
          rawSplits = JSON.parse(req.body.splits as string);
        } catch {
          return next(new BadRequestException('splits must be a valid JSON array.'));
        }
      }
      const parsed = CreateExpenseSchema.safeParse({
        ...req.body,
        amount: Number(req.body.amount),
        splits: rawSplits,
      });
      if (!parsed.success) {
        return next(
          new BadRequestException(parsed.error.errors[0]?.message || 'Validation failed'),
        );
      }
      const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
      res.status(201).json(await create(userId, parsed.data, req.file));
    } catch (e) {
      next(e);
    }
  });
}
