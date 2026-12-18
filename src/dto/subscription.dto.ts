import { boolean, enum as enum_, number, object, string, type infer as Infer } from 'zod';

export const SubscriptionChangeDto = object({ action: enum_(['pause', 'resume', 'keep-current-plan']) }).strict();

export type SubscriptionChange = Infer<typeof SubscriptionChangeDto>;

export const SubscriptionUpgradePreviewDto = object({
  planId: string().min(1).max(40),
  timing: enum_(['now', 'renewal']).default('renewal'),
}).strict();
export const SubscriptionUpgradeDto = SubscriptionUpgradePreviewDto.extend({
  amount: number().int().positive(),
  effectiveAt: number().int().positive(),
  resumesRenewal: boolean().optional(),
  dueNow: number().int().nonnegative().optional(),
  prorationDate: number().int().positive().optional(),
}).strict();

export type SubscriptionChangeTiming = Infer<typeof SubscriptionUpgradePreviewDto>['timing'];
export type SubscriptionUpgrade = Infer<typeof SubscriptionUpgradeDto>;
