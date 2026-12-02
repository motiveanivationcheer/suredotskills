export const PLATFORM_FEE_RATE = 0.30;
export const PLATFORM_FEE_PERCENT = 30;
export const WORKER_ACTIVATION_FEE_NGN = 5000;
export const EMPLOYER_ACTIVATION_FEE_NGN = 5000;

export function roundCurrency(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export interface FeeBreakdown {
  grossAmount: number;
  platformFee: number;
  netAmount: number;
  feeRate: number;
  feePercent: number;
}

/**
 * Dynamically calculates the mandatory 30% cdsure platform fee and 70% net amount.
 * Examples:
 *  - ₦500    -> fee ₦150,   net ₦350
 *  - ₦1,000  -> fee ₦300,   net ₦700
 *  - ₦2,500  -> fee ₦750,   net ₦1,750
 *  - ₦5,000  -> fee ₦1,500, net ₦3,500
 *  - ₦10,000 -> fee ₦3,000, net ₦7,000
 */
export function calculateFeeBreakdown(grossAmountInput: number): FeeBreakdown {
  const grossAmount = Math.max(0, roundCurrency(grossAmountInput));
  const platformFee = roundCurrency(grossAmount * PLATFORM_FEE_RATE);
  const netAmount = Math.max(0, roundCurrency(grossAmount - platformFee));
  return {
    grossAmount,
    platformFee,
    netAmount,
    feeRate: PLATFORM_FEE_RATE,
    feePercent: PLATFORM_FEE_PERCENT,
  };
}
