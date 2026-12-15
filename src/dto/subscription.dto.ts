import { discriminatedUnion, iso, literal, object, type infer as Infer } from 'zod';

export const SubscriptionChangeDto = discriminatedUnion('action', [
  object({ action: literal('pause') }).strict(),
  object({ action: literal('resume') }).strict(),
  object({ action: literal('scheduleCancellation'), date: iso.date() }).strict(),
  object({ action: literal('undoCancellation') }).strict(),
]);

export type SubscriptionChange = Infer<typeof SubscriptionChangeDto>;
