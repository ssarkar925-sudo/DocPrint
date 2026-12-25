export type UpiSurface = 'counter' | 'mobile';

export interface ContextualUpiInput {
  vpa: string;
  merchantName: string;
  merchantCode?: string | null;
  amountInr: number;
  queueCode: string;
  surface: UpiSurface;
}

export type ContextualUpiResult =
  | { mode: 'counter_qr'; uri: string; vpa: string; merchantName: string; amountInr: number; label: string }
  | { mode: 'mobile_intent'; uri: string; vpa: string; merchantName: string; amountInr: number; label: string }
  | { mode: 'pay_at_counter'; vpa: string; merchantName: string; amountInr: number; label: string };

const VPA_RE = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/;

export function isValidUpiVpa(vpa: string): boolean {
  return VPA_RE.test(vpa.trim());
}

export function buildContextualUpiAction(input: ContextualUpiInput): ContextualUpiResult {
  const vpa = input.vpa.trim();
  if (!isValidUpiVpa(vpa)) {
    throw new Error('INVALID_UPI_VPA');
  }
  const amount = Math.max(0, Math.round(input.amountInr * 100) / 100);
  const mc = input.merchantCode?.trim() || '';
  const params = new URLSearchParams({
    pa: vpa,
    pn: input.merchantName.trim().slice(0, 48),
    cu: 'INR',
    tn: `DocPrint ${input.queueCode}`,
  });
  if (amount > 0) params.set('am', amount.toFixed(2));
  if (mc) params.set('mc', mc);

  if (input.surface === 'counter') {
    return {
      mode: 'counter_qr',
      uri: `upi://pay?${params.toString()}`,
      vpa,
      merchantName: input.merchantName,
      amountInr: amount,
      label: `Scan counter QR to pay ₹${amount.toFixed(2)}`,
    };
  }

  // Mobile customer phone: ONLY launch 1-tap UPI Intent for verified Merchant VPAs (mc set).
  // Personal P2P VPAs trigger bank "limit exceeded" errors on deep links -> show Pay at Counter instead.
  if (mc) {
    return {
      mode: 'mobile_intent',
      uri: `upi://pay?${params.toString()}`,
      vpa,
      merchantName: input.merchantName,
      amountInr: amount,
      label: `Pay ₹${amount.toFixed(2)} via UPI App`,
    };
  }

  return {
    mode: 'pay_at_counter',
    vpa,
    merchantName: input.merchantName,
    amountInr: amount,
    label: `Pay ₹${amount.toFixed(2)} at counter (Cash or Counter QR)`,
  };
}
