import { inject, injectable } from 'tsyringe';
import express, { Request } from 'express';
import { BaseController, Controller, Get, Post } from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import BalanceService, { IBalanceService } from './balances.service';
import { IAuthenticatedRequest } from '@/common/types/interface';

/**
 * @swagger
 * tags:
 *   name: Balances
 *   description: Pool balance calculations
 */

@injectable()
@Controller('/pools')
class BalanceController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.BALANCES) router: express.Router,
    @inject(BalanceService) private readonly balanceService: IBalanceService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /pools/{poolId}/balances:
   *   get:
   *     tags: [Balances]
   *     summary: Get simplified balances for a pool
   *     description: |
   *       Returns simplified who-owes-who using a greedy debt simplification algorithm.
   *       Creditors (net positive) are owed money; debtors (net negative) owe money.
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: poolId
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       '200':
   *         description: Balance result
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 balances:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       from:
   *                         type: object
   *                         properties:
   *                           id: { type: string }
   *                           name: { type: string }
   *                       to:
   *                         type: object
   *                         properties:
   *                           id: { type: string }
   *                           name: { type: string }
   *                       amount: { type: number }
   *                       currency: { type: string }
   *                 member_summary:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       user:
   *                         type: object
   *                         properties:
   *                           id: { type: string }
   *                           name: { type: string }
   *                       total_paid: { type: number }
   *                       total_owed: { type: number }
   *                       net_balance: { type: number }
   *                 total_amount: { type: number, description: Total spend across all expenses in the pool }
   *                 amount_collected: { type: number, description: Sum of settled splits — money already paid back }
   *                 outstanding: { type: number, description: Remaining unsettled amount (total_amount - amount_collected) }
   *       '403':
   *         $ref: '#/components/responses/Forbidden'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   */
  @Get('/:poolId/balances')
  async getBalances(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.balanceService.getPoolBalances(req.params['poolId'] as string, userId);
  }
}

export default BalanceController;

/**
 * @swagger
 * /groups/{groupId}/balances:
 *   get:
 *     tags: [Balances]
 *     summary: Get simplified balances for a group
 *     description: |
 *       Returns simplified who-owes-who across all pools in the group,
 *       using a greedy debt simplification algorithm.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200':
 *         description: Balance result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 balances:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       from:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *                       to:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *                       amount: { type: number }
 *                       currency: { type: string }
 *                 member_summary:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       user:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *                       total_paid: { type: number }
 *                       total_owed: { type: number }
 *                       net_balance: { type: number }
 *                 total_amount: { type: number, description: Total spend across all expenses in the group }
 *                 amount_collected: { type: number, description: Sum of settled splits — money already paid back }
 *                 outstanding: { type: number, description: Remaining unsettled amount (total_amount - amount_collected) }
 *       '403':
 *         $ref: '#/components/responses/Forbidden'
 *       '404':
 *         $ref: '#/components/responses/NotFound'
 *       '401':
 *         $ref: '#/components/responses/Unauthorized'
 */
@injectable()
@Controller('/groups')
export class BalanceGroupController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.GROUPS) router: express.Router,
    @inject(BalanceService) private readonly balanceService: IBalanceService,
  ) {
    super(router);
  }

  @Get('/:groupId/balances')
  async getGroupBalances(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.balanceService.getGroupBalances(req.params['groupId'] as string, userId);
  }

  /**
   * @swagger
   * /groups/{groupId}/reminders/{userId}:
   *   post:
   *     tags: [Balances]
   *     summary: Remind someone who owes you, at most once a day
   *     security:
   *       - bearerAuth: []
   */
  @Post('/:groupId/reminders/:userId')
  async remind(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.balanceService.remind(
      req.params['groupId'] as string,
      userId,
      req.params['userId'] as string,
    );
  }
}

/**
 * @swagger
 * /balances:
 *   get:
 *     tags: [Balances]
 *     summary: Get the authenticated user's overall balance summary
 *     description: |
 *       Returns the total amount the authenticated user owes across all pools
 *       and the total amount owed to them by others.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       '200':
 *         description: User balance summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total_owed:
 *                   type: number
 *                   description: Total amount the user owes others (unsettled splits)
 *                 total_owed_to_me:
 *                   type: number
 *                   description: Total amount others owe the user (unsettled splits)
 *                 currency:
 *                   type: string
 *                   example: NGN
 *       '401':
 *         $ref: '#/components/responses/Unauthorized'
 */
@injectable()
@Controller('/balances')
export class BalanceSummaryController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.BALANCES_SUMMARY) router: express.Router,
    @inject(BalanceService) private readonly balanceService: IBalanceService,
  ) {
    super(router);
  }

  @Get('/')
  async getUserBalance(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.balanceService.getUserBalanceSummary(userId);
  }
}
