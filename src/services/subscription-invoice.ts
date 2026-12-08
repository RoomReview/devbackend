import { InternalServerError } from '@/utils/custom-error';

export type StripeInvoice = {
  id: string;
  number?: string | null;
  amount_paid?: number;
  currency?: string;
  hosted_invoice_url?: string | null;
  invoice_pdf?: string | null;
  subscription?: string | null;
  billing_reason?: string;
  lines?: {
    data?: Array<{
      type?: string;
      proration?: boolean;
      period?: { start?: number; end?: number };
      parent?: { type?: string; subscription_item_details?: { proration?: boolean } };
    }>;
  };
  parent?: {
    subscription_details?: {
      subscription?: string | null;
    } | null;
  } | null;
};

export const getPaidInvoicePeriod = (invoice: StripeInvoice) => {
  if (invoice.billing_reason !== 'subscription_create' && invoice.billing_reason !== 'subscription_cycle') {
    return null;
  }
  const line = invoice.lines?.data?.find((item) =>
    (item.type === 'subscription' || item.parent?.type === 'subscription_item_details')
    && !item.proration && !item.parent?.subscription_item_details?.proration,
  );
  const start = line?.period?.start;
  const end = line?.period?.end;
  if (start === undefined || end === undefined || !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end) || start <= 0 || end <= start) {
    throw new InternalServerError({ message: 'Paid subscription invoice has no billing period', code: 'INTERNAL_SERVER_ERROR' });
  }
  return { start: new Date(start * 1000), end: new Date(end * 1000) };
};
