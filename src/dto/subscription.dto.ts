import { enum as enum_, object, type infer as Infer } from 'zod';

export const SubscriptionChangeDto = object({ action: enum_(['pause', 'resume']) }).strict();

export type SubscriptionChange = Infer<typeof SubscriptionChangeDto>;
