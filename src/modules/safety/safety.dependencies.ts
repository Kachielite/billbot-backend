import express from 'express';
import { container } from 'tsyringe';
import SafetyController from './safety.controller';
import SafetyService from './safety.service';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import { registerMount } from '@/common/utils/route-registry';

export function registerSafetyDependencies(): void {
  container.register<express.Router>(ROUTER_TOKENS.SAFETY, {
    useFactory: () => express.Router(),
  });
  container.registerSingleton<SafetyService>(SafetyService);
  container.registerSingleton<SafetyController>(SafetyController);
  registerMount('/safety', container.resolve(SafetyController).getRouter());
}
