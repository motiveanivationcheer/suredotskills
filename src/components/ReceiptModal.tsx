import React, { useState } from 'react';
import {
  CheckCircle2,
  Download,
  Share2,
  Printer,
  X,
  Check,
  ShieldCheck,
  Copy,
} from 'lucide-react';
import { formatNaira, formatReceiptDate } from '../utils/format';

export interface PaymentReceiptData {
  kind: 'payment';
  amount: number;
  grossAmount?: number;
  platformFee?: number;
  senderName: string;
  senderEmail?: string;
  receiver?: string;
  date: string;
  reference: string;
  status: string;
  description?: string;
}

export interface TaskReceiptData {
  kind: 'task';
  taskTitle: string;
  userName: string;
  userEmail?: string;
  rewardAmount: number;
  completionDate: string;
  reference: string;
  status: string;
}

export type ReceiptData = PaymentReceiptData | TaskReceiptData;

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function downloadReceiptAsPng(receipt: ReceiptData) {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 1180;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  // Background
  ctx.fillStyle = '#F8FAFC';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Card
  ctx.fillStyle = '#FFFFFF';
  drawRoundedRect(ctx, 48, 48, 864, 1084, 32);
  ctx.fill();
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Top Header Banner
  ctx.fillStyle = '#0F172A';
  drawRoundedRect(ctx, 48, 48, 864, 210, 32);
  ctx.fill();
  ctx.fillRect(48, 200, 864, 58);

  // Logo Mark
  ctx.fillStyle = '#7C3AED';
  drawRoundedRect(ctx, 96, 92, 56, 56, 16);
  ctx.fill();

  // Checkmark inside logo
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(112, 121);
  ctx.lineTo(121, 130);
  ctx.lineTo(137, 111);
  ctx.stroke();

  // Brand title
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 34px system-ui, -apple-system, sans-serif';
  ctx.fillText('cdsure', 170, 124);

  ctx.fillStyle = '#94A3B8';
  ctx.font = '600 18px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    receipt.kind === 'payment' ? 'Payment Received from cdsure' : 'Task Completion Receipt — cdsure',
    170,
    154
  );

  // Status Tag
  const badgeText = receipt.kind === 'payment' ? 'PAYMENT RECEIVED' : 'TASK COMPLETED';
  ctx.fillStyle = receipt.kind === 'payment' ? '#059669' : '#7C3AED';
  drawRoundedRect(ctx, 96, 186, 250, 40, 12);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 16px system-ui, -apple-system, sans-serif';
  ctx.fillText(badgeText, 118, 212);

  // Amount Highlight
  const amountVal = receipt.kind === 'payment' ? receipt.amount : receipt.rewardAmount;
  ctx.fillStyle = '#64748B';
  ctx.font = '600 18px system-ui, -apple-system, sans-serif';
  ctx.fillText(receipt.kind === 'payment' ? 'AMOUNT CREDITED' : 'REWARD AMOUNT', 96, 320);

  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 58px system-ui, -apple-system, sans-serif';
  ctx.fillText(formatNaira(amountVal), 96, 386);

  // Divider
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(96, 430);
  ctx.lineTo(864, 430);
  ctx.stroke();

  const rows: Array<[string, string]> =
    receipt.kind === 'payment'
      ? [
          ...(receipt.grossAmount && receipt.platformFee
            ? ([
                ['Gross Amount', formatNaira(receipt.grossAmount)],
                ['Platform Fee (30%)', `-${formatNaira(receipt.platformFee)}`],
                ['Net Amount', formatNaira(receipt.amount)],
              ] as Array<[string, string]>)
            : ([['Amount', formatNaira(receipt.amount)]] as Array<[string, string]>)),
          ['Sender', receipt.senderName || 'cdsure Member'],
          ['Receiver', receipt.receiver || 'cdsure Wallet'],
          ['Date', formatReceiptDate(receipt.date)],
          ['Transaction Reference', receipt.reference],
          ['Status', 'SUCCESSFUL'],
        ]
      : [
          ['Task Title', receipt.taskTitle],
          ['User', receipt.userName],
          ['Reward Amount', formatNaira(receipt.rewardAmount)],
          ['Completion Date', formatReceiptDate(receipt.completionDate)],
          ['Transaction Reference', receipt.reference],
          ['Status', 'COMPLETED'],
        ];

  let y = 496;
  for (const [label, value] of rows) {
    ctx.fillStyle = '#64748B';
    ctx.font = '600 20px system-ui, -apple-system, sans-serif';
    ctx.fillText(label, 96, y);

    ctx.fillStyle = label === 'Status' ? '#059669' : '#0F172A';
    ctx.font = label === 'Transaction Reference' ? 'bold 19px monospace' : 'bold 21px system-ui, -apple-system, sans-serif';
    const maxChars = 34;
    const displayVal = String(value).length > maxChars ? `${String(value).slice(0, maxChars)}…` : String(value);
    const metrics = ctx.measureText(displayVal);
    ctx.fillText(displayVal, 864 - metrics.width, y);

    ctx.strokeStyle = '#F1F5F9';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(96, y + 26);
    ctx.lineTo(864, y + 26);
    ctx.stroke();

    y += 78;
  }

  // Footer
  ctx.fillStyle = '#F8FAFC';
  drawRoundedRect(ctx, 96, 986, 768, 92, 18);
  ctx.fill();
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
  ctx.fillText('Thank you for using cdsure.', 328, 1030);
  ctx.fillStyle = '#64748B';
  ctx.font = '500 16px system-ui, -apple-system, sans-serif';
  ctx.fillText('Verified digital transaction record • cdsure', 302, 1058);

  const url = canvas.toDataURL('image/png');
  const a = document.createElement('a');
  a.href = url;
  a.download = `cdsure-receipt-${receipt.reference.replace(/[^a-zA-Z0-9_-]/g, '')}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export const ReceiptCard: React.FC<{
  receipt: ReceiptData;
  onClose?: () => void;
}> = ({ receipt, onClose }) => {
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [copiedRef, setCopiedRef] = useState(false);

  const amountVal = receipt.kind === 'payment' ? receipt.amount : receipt.rewardAmount;
  const dateStr = receipt.kind === 'payment' ? receipt.date : receipt.completionDate;

  const buildShareUrl = () => {
    if (typeof window === 'undefined') return '';
    const params = new URLSearchParams();
    params.set('type', receipt.kind);
    params.set('ref', receipt.reference);
    params.set('amount', String(amountVal));
    params.set('date', dateStr);
    if (receipt.kind === 'payment') {
      params.set('sender', receipt.senderName);
      if (receipt.receiver) params.set('receiver', receipt.receiver);
    } else {
      params.set('title', receipt.taskTitle);
      params.set('user', receipt.userName);
    }
    return `${window.location.origin}/receipt?${params.toString()}`;
  };

  const handleShare = async () => {
    const shareUrl = buildShareUrl();
    const summaryText =
      receipt.kind === 'payment'
        ? `Payment Received from cdsure\nAmount: ${formatNaira(receipt.amount)}\nSender: ${receipt.senderName}\nReceiver: ${receipt.receiver || 'cdsure Wallet'}\nDate: ${formatReceiptDate(receipt.date)}\nRef: ${receipt.reference}\nStatus: SUCCESSFUL\nThank you for using cdsure.`
        : `TASK COMPLETED — cdsure\nTask: ${receipt.taskTitle}\nUser: ${receipt.userName}\nReward: ${formatNaira(receipt.rewardAmount)}\nDate: ${formatReceiptDate(receipt.completionDate)}\nRef: ${receipt.reference}\nStatus: COMPLETED\nThank you for using cdsure.`;

    try {
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({
          title: receipt.kind === 'payment' ? 'Payment Received from cdsure' : 'Task Completion Receipt — cdsure',
          text: summaryText,
          url: shareUrl,
        });
        setShareNote('Receipt shared successfully.');
        return;
      }
    } catch {}

    try {
      await navigator.clipboard.writeText(`${summaryText}\n${shareUrl}`);
      setShareNote('Receipt details & link copied to clipboard.');
      setTimeout(() => setShareNote(null), 3500);
    } catch {
      setShareNote('Unable to copy automatically. Use Download or Print instead.');
    }
  };

  const handleCopyRef = async () => {
    try {
      await navigator.clipboard.writeText(receipt.reference);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 2000);
    } catch {}
  };

  const rows: Array<{ label: string; value: string; mono?: boolean; accent?: boolean }> =
    receipt.kind === 'payment'
      ? [
          ...(receipt.grossAmount && receipt.platformFee
            ? [
                { label: 'Gross Amount', value: formatNaira(receipt.grossAmount) },
                { label: 'Platform Fee (30%)', value: `-${formatNaira(receipt.platformFee)}` },
                { label: 'Net Credited / Payout', value: formatNaira(receipt.amount) },
              ]
            : [{ label: 'Amount', value: formatNaira(receipt.amount) }]),
          {
            label: 'Sender',
            value: receipt.senderEmail
              ? `${receipt.senderName} (${receipt.senderEmail})`
              : receipt.senderName,
          },
          { label: 'Receiver', value: receipt.receiver || 'cdsure Wallet' },
          { label: 'Date', value: formatReceiptDate(receipt.date) },
          { label: 'Transaction Reference', value: receipt.reference, mono: true },
          { label: 'Status', value: 'SUCCESSFUL', accent: true },
        ]
      : [
          { label: 'Task Title', value: receipt.taskTitle },
          { label: 'User', value: receipt.userName },
          { label: 'Reward Amount', value: formatNaira(receipt.rewardAmount) },
          { label: 'Completion Date', value: formatReceiptDate(receipt.completionDate) },
          { label: 'Transaction Reference', value: receipt.reference, mono: true },
          { label: 'Status', value: 'COMPLETED', accent: true },
        ];

  return (
    <div className="receipt-print-area w-full max-w-md mx-auto bg-white rounded-3xl border border-slate-200 shadow-2xl overflow-hidden">
      {/* Top Dark Brand Header */}
      <div className="bg-slate-900 text-white px-6 py-5 relative">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close receipt"
            className="no-print absolute top-4 right-4 w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-slate-300 hover:text-white transition"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-xl bg-[#7C3AED] flex items-center justify-center shadow-md shadow-purple-500/30 shrink-0">
            <Check className="w-5 h-5 text-white stroke-[3]" />
          </div>
          <div>
            <p className="text-base font-extrabold tracking-tight leading-none">cdsure</p>
            <p className="text-[11px] text-slate-300 font-medium mt-1">
              {receipt.kind === 'payment' ? 'Payment Received from cdsure' : 'Task Completion Receipt'}
            </p>
          </div>
        </div>

        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[11px] font-extrabold tracking-wider uppercase">
          <CheckCircle2 className="w-3.5 h-3.5" />
          <span>{receipt.kind === 'payment' ? 'PAYMENT RECEIVED' : 'TASK COMPLETED'}</span>
        </div>

        <div className="mt-4">
          <p className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
            {receipt.kind === 'payment' ? 'Amount Credited' : 'Reward Credited'}
          </p>
          <p className="text-3xl sm:text-4xl font-black tracking-tight text-white mt-0.5 tabular-nums">
            {formatNaira(amountVal)}
          </p>
        </div>
      </div>

      {/* Receipt Details */}
      <div className="p-6 space-y-3">
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex items-start justify-between gap-3 py-2 border-b border-slate-100 last:border-b-0 text-xs"
          >
            <span className="text-slate-500 font-medium shrink-0">{row.label}</span>
            <div className="flex items-center gap-1.5 text-right min-w-0">
              <span
                className={`break-all ${
                  row.accent
                    ? 'px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-extrabold border border-emerald-200'
                    : row.mono
                    ? 'font-mono font-bold text-slate-900 text-[11px]'
                    : 'font-bold text-slate-900'
                }`}
              >
                {row.value}
              </span>
              {row.mono && (
                <button
                  type="button"
                  onClick={handleCopyRef}
                  className="no-print text-slate-400 hover:text-[#7C3AED] transition shrink-0"
                  title="Copy reference"
                >
                  {copiedRef ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
          </div>
        ))}

        {/* Footer Statement */}
        <div className="mt-4 pt-3 border-t border-dashed border-slate-200 text-center space-y-1">
          <p className="text-xs font-bold text-slate-800">Thank you for using cdsure.</p>
          <p className="text-[11px] text-slate-400 flex items-center justify-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            <span>Official cdsure Transaction Receipt</span>
          </p>
        </div>

        {shareNote && (
          <div className="no-print text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 text-center">
            {shareNote}
          </div>
        )}

        {/* Action Buttons */}
        <div className="no-print grid grid-cols-3 gap-2 pt-2">
          <button
            type="button"
            onClick={() => downloadReceiptAsPng(receipt)}
            className="py-2.5 px-3 bg-[#7C3AED] hover:bg-[#6D28D9] text-white text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 shadow-sm transition"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download</span>
          </button>
          <button
            type="button"
            onClick={handleShare}
            className="py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 shadow-sm transition"
          >
            <Share2 className="w-3.5 h-3.5" />
            <span>Share</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="py-2.5 px-3 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 transition"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export const ReceiptModal: React.FC<{
  receipt: ReceiptData | null;
  onClose: () => void;
}> = ({ receipt, onClose }) => {
  if (!receipt) return null;
  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div className="w-full max-w-md my-auto animate-fade-in" onClick={(e) => e.stopPropagation()}>
        <ReceiptCard receipt={receipt} onClose={onClose} />
      </div>
    </div>
  );
};
