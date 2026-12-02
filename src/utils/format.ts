export function formatNaira(amount: number | string | null | undefined): string {
  const num = Number(amount || 0);
  const safe = Number.isFinite(num) ? num : 0;
  return `₦${safe.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatReceiptDate(isoOrDate?: string | Date | null): string {
  if (!isoOrDate) return new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return String(isoOrDate);
  return d.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
}
