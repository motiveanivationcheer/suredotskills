import React, { useMemo } from 'react';
import { ArrowLeft } from 'lucide-react';
import { ReceiptCard, type ReceiptData } from '../components/ReceiptModal';
import { useAuth } from '../context/AuthContext';

export const ReceiptPage: React.FC = () => {
  const { firebaseUser, userProfile, navigate } = useAuth();

  const receipt = useMemo<ReceiptData>(() => {
    if (typeof window === 'undefined') {
      return {
        kind: 'payment',
        amount: 0,
        senderName: 'cdsure Member',
        receiver: 'cdsure Wallet',
        date: new Date().toISOString(),
        reference: 'CDSURE-RECEIPT',
        status: 'SUCCESSFUL',
      };
    }

    const hashQuery = window.location.hash.includes('?')
      ? window.location.hash.split('?')[1]
      : '';
    const params = new URLSearchParams(window.location.search || hashQuery);
    const kind = params.get('type') === 'task' ? 'task' : 'payment';
    const amount = Number(params.get('amount') || 0) || 0;
    const ref = params.get('ref') || params.get('reference') || 'CDSURE-RECEIPT';
    const date = params.get('date') || new Date().toISOString();

    if (kind === 'task') {
      return {
        kind: 'task',
        taskTitle: params.get('title') || 'Completed Task',
        userName: params.get('user') || userProfile?.name || 'cdsure Member',
        rewardAmount: amount,
        completionDate: date,
        reference: ref,
        status: 'COMPLETED',
      };
    }

    return {
      kind: 'payment',
      amount,
      senderName: params.get('sender') || userProfile?.name || 'cdsure Member',
      receiver: params.get('receiver') || 'cdsure Wallet',
      date,
      reference: ref,
      status: 'SUCCESSFUL',
    };
  }, [userProfile]);

  const handleBack = () => {
    if (!firebaseUser) {
      navigate('/login');
    } else if (userProfile?.role === 'employer') {
      navigate('/employer-dashboard');
    } else {
      navigate('/earner-dashboard');
    }
  };

  return (
    <div className="min-h-screen bg-[#f8fafc] flex flex-col items-center justify-center p-4 py-10">
      <div className="no-print w-full max-w-md mb-4 flex items-center justify-between">
        <button
          type="button"
          onClick={handleBack}
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 hover:text-[#7C3AED] bg-white border border-slate-200 px-3.5 py-2 rounded-xl shadow-xs transition"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to cdsure</span>
        </button>
        <span className="text-[11px] font-bold text-slate-400">cdsure Receipt</span>
      </div>

      <ReceiptCard receipt={receipt} />
    </div>
  );
};
