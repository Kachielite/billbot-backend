import { inject, injectable } from 'tsyringe';
import express, { Request } from 'express';
import {
  BaseController,
  Controller,
  Delete,
  Get,
  Post,
} from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import { IAuthenticatedRequest } from '@/common/types/interface';
import SafetyService from './safety.service';
import { BlockUserDTO, BlockUserSchema, CreateReportDTO, CreateReportSchema } from './safety.dto';

const me = (req: Request) => (req as unknown as IAuthenticatedRequest).user?.id as string;

/**
 * @swagger
 * tags:
 *   name: Safety
 *   description: Blocking people and reporting content
 */

@injectable()
@Controller('/safety')
class SafetyController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.SAFETY) router: express.Router,
    @inject(SafetyService) private readonly safetyService: SafetyService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /safety/blocks:
   *   get:
   *     tags: [Safety]
   *     summary: People you have blocked
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '200':
   *         description: Their ids and names
   */
  @Get('/blocks')
  async listBlocked(req: Request) {
    return this.safetyService.listBlocked(me(req));
  }

  /**
   * @swagger
   * /safety/blocks:
   *   post:
   *     tags: [Safety]
   *     summary: Block someone you share a group with
   *     description: Stops their invites, reminders and expense alerts from reaching you.
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '201':
   *         description: Blocked
   */
  @Post('/blocks', { validate: BlockUserSchema, statusCode: 201 })
  async block(req: Request) {
    return this.safetyService.block(me(req), (req.body as BlockUserDTO).userId);
  }

  /**
   * @swagger
   * /safety/blocks/{userId}:
   *   delete:
   *     tags: [Safety]
   *     summary: Unblock someone
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '200':
   *         description: Unblocked
   */
  @Delete('/blocks/:userId')
  async unblock(req: Request) {
    return this.safetyService.unblock(me(req), req.params['userId'] as string);
  }

  /**
   * @swagger
   * /safety/reports:
   *   post:
   *     tags: [Safety]
   *     summary: Report a person or an expense
   *     description: Saves the report and emails it to support.
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '201':
   *         description: Report sent
   */
  @Post('/reports', { validate: CreateReportSchema, statusCode: 201 })
  async report(req: Request) {
    return this.safetyService.report(me(req), req.body as CreateReportDTO);
  }
}

export default SafetyController;
