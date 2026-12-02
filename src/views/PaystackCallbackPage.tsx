import React, { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import confetti from 'canvas-confetti';
import {
  CheckCircle2,
  XCircle,
  ArrowRight,
  RefreshCw,
  ShieldCheck,
  ShoppingBag,
  Download,
} from 'lucide-react';
import { ReceiptCard } from '../components/ReceiptModal';
import { formatNaira } from '../utils/format';

export const PaystackCallbackPage: React.FC = () => {
  const { verifyPaystackPayment, verifyWalletFunding, navigate, userProfile, loading } = useAuth();
  const [verifying, setVerifying] = useState<boolean>(true);
  const [success, setSuccess] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refCode, setRefCode] = useState<string>('');
  const [verifiedData, setVerifiedData] = useState<{
    purpose?: string;
    productId?: string | null;
    delivered?: boolean;
    delivery_url?: string | null;
    status?: string;
    amount?: number;
    gross_amount?: number;
    platform_fee?: number;
    net_amount?: number;
    balance?: number;
    sender_name?: string;
    sender_email?: string;
    verified_at?: string;
  } | null>(null);

  useEffect(() => {
    if (loading) return;
    let cancelled = false;

    const handleVerify = async () => {
      const hashStr = window.location.hash || '';
      const searchStr = window.location.search || '';
      const searchParams = new URLSearchParams(searchStr);
      const hashParams = new URLSearchParams(hashStr.includes('?') ? hashStr.split('?')[1] : '');

      const reference =
        searchParams.get('reference') ||
        searchParams.get('trxref') ||
        hashParams.get('reference') ||
        hashParams.get('trxref') ||
        '';
      const typeHint = searchParams.get('type') || hashParams.get('type') || '';
      setRefCode(reference);

      if (!reference) {
        setVerifying(false);
        setErrorMessage('No payment reference found in callback.');
        return;
      }

      try {
        const isWalletFunding =
          typeHint === 'wallet_funding' ||
          typeHint === 'deposit' ||
          reference.startsWith('CDSURE-DEP');
        const result = isWalletFunding
          ? await verifyWalletFunding(reference)
          : await verifyPaystackPayment(reference);

        if (cancelled) return;

        if (result.success && result.status === 'success') {
          setSuccess(true);
          const netVal = Number(result.net_amount ?? result.amount_credited ?? result.amount ?? 0);
          setVerifiedData({
            purpose: result.purpose || (isWalletFunding ? 'wallet_funding' : undefined),
            productId: (result as any).productId,
            delivered: (result as any).delivered,
            delivery_url: (result as any).delivery_url,
            status: result.status,
            amount: netVal,
            gross_amount: Number(result.gross_amount ?? result.amount ?? netVal),
            platform_fee: Number(result.platform_fee ?? 0),
            net_amount: netVal,
            balance: result.balance,
            sender_name: result.sender_name || userProfile?.name || 'cdsure Member',
            sender_email: result.sender_email || userProfile?.email || '',
            verified_at: result.verified_at || new Date().toISOString(),
          });
          try {
            confetti({
              particleCount: 100,
              spread: 70,
              origin: { y: 0.6 },
            });
          } catch (_e) {}
        } else {
          setVerifiedData({ status: result.status });
          setErrorMessage(result.error || 'Payment verification could not be completed.');
        }
      } catch (err: any) {
        if (!cancelled) {
          setErrorMessage(err?.message || 'Unable to verify payment right now. Please try again.');
        }
      } finally {
        if (!cancelled) {
          setVerifying(false);
        }
      }
    };

    void handleVerify();
    return () => {
      cancelled = true;
    };
  }, [loading, verifyPaystackPayment, verifyWalletFunding]);

  const handleContinue = () => {
    if (
      verifiedData?.delivered ||
      verifiedData?.productId ||
      verifiedData?.purpose === 'marketplace_purchase' ||
      verifiedData?.purpose === 'subscription'
    ) {
      navigate('/marketplace');
      return;
    }
    if (userProfile?.payment_status !== 'paid') {
      navigate('/activate');
      return;
    }
    if (userProfile?.role === 'employer') {
      navigate('/employer-dashboard');
    } else {
      navigate('/earner-dashboard');
    }
  };

  const isWalletSuccess =
    verifiedData?.purpose === 'wallet_funding' || verifiedData?.purpose === 'deposit';

  if (!verifying && success && isWalletSuccess) {
    return (
      <div className="min-h-screen bg-[#f8fafc] flex flex-col items-center justify-center p-4 py-8 selection:bg-[#7C3AED] selection:text-white space-y-5">
        <div className="no-print text-center max-w-md space-y-2">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center shadow-sm">
            <CheckCircle2 className="w-7 h-7 stroke-[2.5]" />
          </div>
          <h1 className="text-2xl font-black text-slate-900">Payment Received - cdsure</h1>
          <p className="text-xs sm:text-sm text-slate-600">
            {verifiedData?.platform_fee ? (
              <>
                Paid{' '}
                <strong className="text-slate-900 tabular-nums">
                  {formatNaira(verifiedData.gross_amount || 0)}
                </strong>{' '}
                • 30% platform fee:{' '}
                <strong className="text-slate-700 tabular-nums">
                  -{formatNaira(verifiedData.platform_fee)}
                </strong>{' '}
                • Credited{' '}
                <strong className="text-emerald-700 tabular-nums">
                  {formatNaira(verifiedData.net_amount || verifiedData.amount || 0)}
                </strong>
                .
              </>
            ) : (
              'Your wallet has been funded successfully.'
            )}
            {verifiedData?.balance !== undefined && (
              <>
                {' '}New wallet balance:{' '}
                <strong className="text-emerald-700 tabular-nums">
                  {formatNaira(verifiedData.balance)}
                </strong>
              </>
            )}
          </p>
        </div>

        <ReceiptCard
          receipt={{
            kind: 'payment',
            amount: Number(verifiedData?.amount || 0),
            grossAmount: verifiedData?.gross_amount,
            platformFee: verifiedData?.platform_fee,
            senderName: verifiedData?.sender_name || userProfile?.name || 'cdsure Member',
            senderEmail: verifiedData?.sender_email || userProfile?.email || '',
            receiver: 'cdsure Wallet',
            date: verifiedData?.verified_at || new Date().toISOString(),
            reference: refCode,
            status: 'SUCCESSFUL',
          }}
        />

        <div className="no-print w-full max-w-md">
          <button
            type="button"
            onClick={handleContinue}
            className="w-full py-3.5 px-6 bg-[#0f172a] hover:bg-slate-800 text-white font-bold rounded-2xl text-sm flex items-center justify-center gap-2 shadow-lg transition-all active:scale-[0.99]"
          >
            <span>Return to Dashboard & Wallet</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f8fafc] flex flex-col items-center justify-center p-4 selection:bg-[#7C3AED] selection:text-white">
      <div className="w-full max-w-md bg-white rounded-3xl p-6 sm:p-8 shadow-xl shadow-slate-200/70 border border-slate-100 text-center">
        {verifying && (
          <div className="space-y-4 py-6">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-purple-50 text-[#7C3AED] flex items-center justify-center animate-spin">
              <RefreshCw className="w-8 h-8 stroke-[2.5]" />
            </div>
            <h2 className="text-xl font-black text-[#0f172a]">Verifying Payment - cdsure</h2>
            <p className="text-xs text-slate-500">
              Confirming your transaction and updating your cdsure account...
            </p>
            {refCode && (
              <p className="text-[11px] font-mono text-purple-600 bg-purple-50 p-2 rounded-xl">
                Ref: {refCode}
              </p>
            )}
          </div>
        )}

        {!verifying && success && (
          <div className="space-y-4 py-4 animate-in zoom-in-95 duration-200">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center shadow-lg shadow-emerald-500/20">
              <CheckCircle2 className="w-9 h-9 stroke-[2.5]" />
            </div>
            <h2 className="text-2xl font-black text-[#0f172a]">
              {verifiedData?.delivered
                ? 'Purchase Verified & Unlocked!'
                : 'Payment Received - cdsure'}
            </h2>
            <p className="text-xs sm:text-sm text-slate-600">
              {verifiedData?.delivered
                ? 'Your payment has been verified and your digital package is ready in the cdsure Marketplace.'
                : 'Your transaction has been verified. Your cdsure account is now updated and active.'}
            </p>

            <div className="p-3 bg-emerald-50/60 border border-emerald-100 rounded-2xl flex items-center gap-2 text-left">
              <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" />
              <span className="text-[11px] text-emerald-800 font-medium leading-relaxed">
                Verified by cdsure. Reference: <span className="font-mono font-bold">{refCode}</span>
              </span>
            </div>

            <button
              onClick={handleContinue}
              className="w-full py-3.5 px-6 bg-[#7C3AED] hover:bg-[#6D28D9] text-white font-bold rounded-2xl text-sm flex items-center justify-center gap-2 shadow-lg shadow-purple-600/30 transition-all active:scale-[0.99]"
            >
              {verifiedData?.delivered ? (
                <>
                  <Download className="w-4 h-4" />
                  <span>Open My Marketplace Downloads</span>
                </>
              ) : (
                <>
                  <span>Continue to Dashboard</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        )}

        {!verifying && !success && (
          <div className="space-y-4 py-4 animate-in zoom-in-95 duration-200">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center shadow-lg shadow-rose-500/20">
              <XCircle className="w-9 h-9 stroke-[2.5]" />
            </div>
            <h2 className="text-xl font-black text-[#0f172a]">
              {verifiedData?.status === 'abandoned'
                ? 'Payment Cancelled'
                : verifiedData?.status === 'failed'
                ? 'Payment Failed'
                : 'Verification Incomplete'}
            </h2>
            <p className="text-xs text-rose-600 bg-rose-50 p-3 rounded-2xl border border-rose-100 leading-relaxed">
              {errorMessage || 'Payment not verified. Try again.'}
            </p>
            {refCode && (
              <p className="text-[10px] font-mono text-slate-400">
                Reference: {refCode}
              </p>
            )}

            <div className="flex gap-2.5 pt-2">
              <button
                onClick={() => navigate(userProfile?.payment_status === 'paid' ? '/marketplace' : '/activate')}
                className="flex-1 py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs flex items-center justify-center gap-1 transition"
              >
                <ShoppingBag className="w-3.5 h-3.5" />
                <span>{userProfile?.payment_status === 'paid' ? 'Marketplace' : 'Activation Screen'}</span>
              </button>
              <button
                onClick={() => window.location.reload()}
                className="flex-1 py-3 px-4 bg-[#7C3AED] hover:bg-[#6D28D9] text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry Check</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
