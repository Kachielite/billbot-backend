import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { BadRequestException } from '@/common/exception';
import { IAuthenticatedRequest } from '@/common/types/interface';
import { validateImageMagicBytes } from '@/common/utils/file-validator';
import { CreateSettlementDTO, CreateSettlementSchema } from './settlements.dto';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG, PNG, and WebP images are allowed'));
    }
  },
});

/** Reads a payment form, with or without proof, and answers with what `create` saves. */
export function receivePayment(
  req: Request,
  res: Response,
  next: NextFunction,
  create: (
    userId: string,
    data: CreateSettlementDTO,
    file?: Express.Multer.File,
  ) => Promise<unknown>,
): void {
  upload.single('proof')(req, res, async (err) => {
    if (err) return next(new BadRequestException(err.message));
    if (req.file && !validateImageMagicBytes(req.file.buffer, req.file.mimetype)) {
      return next(new BadRequestException('File content does not match the declared type.'));
    }
    try {
      const parsed = CreateSettlementSchema.safeParse({
        ...req.body,
        amount: Number(req.body.amount),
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
