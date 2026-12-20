import { inject, injectable } from 'tsyringe';
import express, { NextFunction, Request, Response } from 'express';
import { BaseController, Controller, Get, Post } from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import SettlementService, { ISettlementService } from './settlements.service';
import { receivePayment } from './settlements.upload';
import { IAuthenticatedRequest } from '@/common/types/interface';

@injectable()
@Controller('/groups')
class SettlementGroupController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.GROUPS) router: express.Router,
    @inject(SettlementService) private readonly settlementService: ISettlementService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /groups/{groupId}/settlements:
   *   post:
   *     tags: [Settlements]
   *     summary: Pay towards everything owed in a group
   *     security:
   *       - bearerAuth: []
   *   get:
   *     tags: [Settlements]
   *     summary: List every payment in a group
   *     security:
   *       - bearerAuth: []
   */
  @Post('/:groupId/settlements', { statusCode: 201 })
  async createSettlement(req: Request, res: Response, next: NextFunction) {
    receivePayment(req, res, next, (userId, data, file) =>
      this.settlementService.createGroupSettlement(
        req.params['groupId'] as string,
        userId,
        data,
        file,
      ),
    );
  }

  @Get('/:groupId/settlements')
  async listSettlements(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as string;
    return this.settlementService.listGroupSettlements(req.params['groupId'] as string, userId);
  }
}

export default SettlementGroupController;
