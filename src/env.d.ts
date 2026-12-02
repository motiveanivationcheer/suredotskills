/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly PUBLIC_PAYSTACK_PUBLIC_KEY?: string;
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
  readonly VITE_FIREBASE_PROJECT_ID?: string;
  readonly VITE_FIREBASE_STORAGE_BUCKET?: string;
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface PaystackV2Callbacks {
  onSuccess?: (transaction: { reference: string; status?: string; trans?: string; message?: string }) => void;
  onCancel?: () => void;
  onError?: (error: { message?: string }) => void;
  onLoad?: (response: any) => void;
}

interface PaystackPopConstructor {
  new (): {
    resumeTransaction: (accessCode: string, callbacks?: PaystackV2Callbacks) => void;
    newTransaction: (options: {
      key: string;
      email: string;
      amount: number;
      currency?: string;
      reference?: string;
      metadata?: Record<string, any>;
    } & PaystackV2Callbacks) => void;
  };
  setup?: (options: {
    key: string;
    email: string;
    amount: number;
    currency?: string;
    ref?: string;
    reference?: string;
    metadata?: Record<string, any>;
    callback?: (response: { reference: string; status?: string }) => void;
    onClose?: () => void;
  }) => { openIframe: () => void };
}

interface Window {
  __CDSURE_PAYSTACK_PUBLIC_KEY__?: string;
  PaystackPop?: PaystackPopConstructor;
}
