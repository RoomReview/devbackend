import { array, boolean, email, number, object, string, uuid, type infer as Infer } from 'zod';

const code = string().trim().min(1).max(80).regex(/^[A-Z0-9_-]+$/i);
const eligibleEmails = array(string().trim().max(254).pipe(email())).max(500);

export const CreateSubscriptionPromoDto = object({ code, percentOff: number().int().min(1).max(100), eligibleEmails }).strict();
export const UpdateSubscriptionPromoDto = object({ eligibleEmails: eligibleEmails.optional(), active: boolean().optional() })
  .strict()
  .refine((value) => value.eligibleEmails !== undefined || value.active !== undefined, { message: 'Choose what to update' });
export const SubscriptionPromoParamsDto = object({ id: uuid() });
export type CreateSubscriptionPromo = Infer<typeof CreateSubscriptionPromoDto>;
export type UpdateSubscriptionPromo = Infer<typeof UpdateSubscriptionPromoDto>;
