import { inject, injectable } from 'tsyringe';
import express, { NextFunction, Request, Response } from 'express';
import { BaseController, Controller, Get, Post } from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import SettlementService, { ISettlementService } from './settlements.service';
import { receivePayment } from './settlements.upload';
import { IAuthenticatedRequest } from '@/common/types/interface';

/**
 * @swagger
 * tags:
 *   name: Settlements
 */

@injectable()
@Controller('/pools')
class SettlementPoolController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.POOLS) router: express.Router,
    @inject(SettlementService) private readonly settlementService: ISettlementService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /pools/{poolId}/settlements:
   *   post:
   *     tags: [Settlements]
   *     summary: Submit a settlement, optionally with proof of payment
   *     description: |
   *       Payer records a bank transfer, with an optional proof image. Creates settlement with status 'pending_verification'.
   *       Proof image is stored on Supabase Storage. AI parses the proof non-blockingly.
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: poolId
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         multipart/form-data:
   *           schema:
   *             type: object
   *             required: [toUserId, amount]
   *             properties:
   *               toUserId: { type: string, format: uuid }
   *               amount: { type: number }
   *               proof: { type: string, format: binary, description: Screenshot of transfer confirmation }
   *               note: { type: string }
   *     responses:
   *       '201':
   *         description: Settlement submitted
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 id: { type: string }
   *                 status: { type: string, example: pending_verification }
   *                 proof_url: { type: string }
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   *       '403':
   *         $ref: '#/components/responses/Forbidden'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   */
  @Post('/:poolId/settlements', { statusCode: 201 })
  async createSettlement(req: Request, res: Response, next: NextFunction) {
    receivePayment(req, res, next, (userId, data, file) =>
      this.settlementService.createSettlement(req.params['poolId'] as string, userId, data, file),
    );
  }

  /**
   * @swagger
   * /pools/{poolId}/settlements:
   *   get:
   *     tags: [Settlements]
   *     summary: List settlements in a pool
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: poolId
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       '200':
   *         description: Settlement list with statuses
   *         content:
   *           application/json:
   *             schema:
   *               type: array
   *               items:
   *                 type: object
   *                 properties:
   *                   id: { type: string }
   *                   pool_id: { type: string, nullable: true }
   *                   from_user: { type: string, nullable: true }
   *                   to_user: { type: string, nullable: true }
   *                   amount: { type: string, example: '5000.00' }
   *                   currency: { type: string, example: NGN }
   *                   proof_url: { type: string, nullable: true }
   *                   note: { type: string, nullable: true }
   *                   status: { type: string, enum: [pending_verification, settled, disputed] }
   *                   disputed_reason: { type: string, nullable: true }
   *                   confirmed_at: { type: string, format: date-time, nullable: true }
   *                   created_at: { type: string, format: date-time }
   *       '403':
   *         $ref: '#/components/responses/Forbidden'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   */
  @Get('/:poolId/settlements')
  async listSettlements(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.settlementService.listSettlements(req.params['poolId'] as string, userId);
  }
}

export default SettlementPoolController;
