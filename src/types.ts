export interface D1User {
  uid: string;
  email: string;
  full_name?: string;
  is_activated: number; // 0 or 1
  activation_payment_reference?: string | null;
  activation_screenshot_url?: string | null;
  admin_confirmed_at?: string | null;
  tasks_available_at?: string | null;
  payment_status?: 'unpaid' | 'pending_admin' | 'confirmed';
  referral_code: string;
  referred_by: string | null;
  balance: number;
  total_earned: number;
  referral_earnings: number;
  created_at: string;
}

export type ActivationStatusType = 'not_found' | 'pending_approval' | 'confirmed_waiting_24h' | 'active';

export interface CheckStatusResponse {
  status: ActivationStatusType;
  message?: string;
  transaction_id?: string;
  screenshot_url?: string;
  amount?: number;
  submitted_at?: string;
  tasks_available_at?: string;
  remaining_ms?: number;
  formatted_start_time?: string;
  same_time_tomorrow?: string;
  user?: D1User;
  balance?: number;
  total_earned?: number;
  referral_earnings?: number;
}

export interface Task {
  id: string;
  title: string;
  reward: number;
  link: string;
  instructions?: string;
  expires_at?: string;
  completed?: boolean;
  completionStatus?: 'pending_review' | 'approved' | 'rejected';
  proof_screenshot_url?: string;
  locked24h?: boolean;
  tasksAvailableAt?: string;
  startTimeMessage?: string;
}

export interface ReferralRecord {
  id: string;
  referrer_uid: string;
  referred_uid?: string;
  referred_email?: string;
  referred_name?: string;
  bonus: number;
  date: string;
}

export interface WithdrawalRecord {
  id: string;
  uid: string;
  amount: number;
  gross_amount?: number;
  platform_fee?: number;
  net_amount?: number;
  funds_reserved?: number;
  status: 'pending' | 'paid' | 'rejected' | 'failed' | 'Pending' | 'Paid' | 'Rejected' | 'Failed';
  bank_name?: string;
  account_number?: string;
  account_name?: string;
  date: string;
  completed_at?: string | null;
}

export interface PaymentRecord {
  id: string;
  uid: string;
  amount: number;
  gross_amount?: number;
  platform_fee?: number;
  net_amount?: number;
  gateway: 'bank_transfer' | string;
  tx_ref?: string;
  reference?: string;
  transaction_id?: string;
  status: 'approved' | 'verified' | 'pending_admin' | 'pending' | 'failed';
  proof_screenshot_url?: string;
  admin_confirmed_at?: string;
  verified_at?: string;
  date: string;
}

export interface CompletionRecord {
  id: string;
  uid: string;
  task_id: string;
  task_title?: string;
  user_email?: string;
  proof_screenshot_url: string;
  status: 'pending_review' | 'approved' | 'rejected';
  submitted_at: string;
  reviewed_at?: string;
  reward?: number;
}

export interface EmailVerification {
  id: string;
  uid: string;
  code: string;
  link_token: string;
  expires_at: string;
  verified: number;
}

export interface ActivationFeeSettings {
  earner_fee: number;
  employer_fee: number;
  activation_bonus_earner: number;
  activation_bonus_employer: number;
}

export interface UserProfile {
  uid: string;
  name: string;
  email: string;
  phone?: string;
  role: 'pending' | 'earner' | 'employer';
  requested_role: 'earner' | 'employer' | '';
  payment_status: 'unpaid' | 'paid';
  status: 'pending' | 'active';
  activation_reference?: string | null;
  activation_amount?: number;
  employer_approved: number; // 0 or 1
  employer_approved_at?: string | null;
  employer_status: 'none' | 'pending' | 'approved' | 'rejected';
  employer_rejection_reason?: string | null;
  activation_proof_url?: string | null;
  avatar_url?: string | null;
  balance: number;
  total_deposited: number;
  total_withdrawn: number;
  total_earned: number;
  total_fees_paid?: number;
  is_verified: boolean;
  is_activated?: boolean | number;
  activation_paid_at?: string;
  createdAt?: any;
}

export interface TransactionRecord {
  id: string;
  userId?: string;
  user_id?: string;
  role?: 'employer' | 'earner';
  transaction_type?: string;
  type: string;
  grossAmount?: number;
  gross_amount?: number;
  amount?: number;
  feePercent?: number; // 30
  feeAmount?: number;
  platform_fee?: number;
  netAmount?: number;
  net_amount?: number;
  status: string;
  createdAt?: string;
  created_at?: string;
  completed_at?: string | null;
  reference?: string;
  description?: string;
}

export interface PlatformEarningRecord {
  id: string;
  transactionId?: string;
  userId?: string;
  user_id?: string;
  userEmail?: string;
  user_email?: string;
  userName?: string;
  role?: 'employer' | 'earner';
  transaction_type?: string;
  reference?: string;
  grossAmount?: number;
  gross_amount?: number;
  feeAmount?: number;
  platform_fee?: number;
  net_amount?: number;
  status?: string;
  source?: string;
  createdAt?: string;
  created_at?: string;
  completed_at?: string | null;
}

export interface PlatformEarningsSummary {
  total_deposits_gross: number;
  total_deposits_net: number;
  total_deposits_fees: number;
  total_withdrawals_gross: number;
  total_withdrawals_payout: number;
  total_withdrawals_fees: number;
  total_activation_payments_gross: number;
  total_activation_fees: number;
  total_activation_net: number;
  total_marketplace_fees: number;
  total_platform_fees_collected: number;
  fee_breakdown_30_percent: {
    deposits: number;
    withdrawals: number;
    activations: number;
    marketplace: number;
    total: number;
  };
  successful_transactions_count: number;
  pending_transactions_count: number;
  failed_transactions_count: number;
  recent_transactions: PlatformEarningRecord[];
  totalCombined: number;
  totalEmployer: number;
  totalEarner: number;
  recentEarnings: PlatformEarningRecord[];
}

export interface ActivationPayment {
  id: string;
  userId: string;
  user_id?: string;
  email: string;
  role: 'employer' | 'earner';
  method: 'Paystack' | string;
  amount: number;
  feeAmount?: number;
  fee_amount?: number;
  netAmount?: number;
  net_amount?: number;
  senderName: string;
  sender_name?: string;
  senderNumber?: string;
  sender_number?: string;
  reference: string;
  proofImageUrl: string;
  proof_image?: string;
  status: 'pending' | 'confirmed' | 'released' | 'rejected' | string;
  adminNote?: string | null;
  admin_note?: string | null;
  createdAt: string;
  created_at?: string;
  confirmedAt?: string | null;
  confirmed_at?: string | null;
  releasedAt?: string | null;
  released_at?: string | null;
  userName?: string;
  user_name?: string;
  is_activated?: number;
}


