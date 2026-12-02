// Frontend-only Paystack public key configuration & Inline v2 Checkout helper.
// SECURITY: Uses import.meta.env.PUBLIC_PAYSTACK_PUBLIC_KEY + SSR runtime bridge ONLY (never PAYSTACK_SECRET_KEY).

export interface PaystackPublicKeyConfig {
  valid: boolean;
  key: string;
  mode: 'live' | 'test' | 'unconfigured';
  error?: string;
}

export interface PaystackInlineCheckoutParams {
  email: string;
  amountInKobo: number;
  reference: string;
  accessCode?: string;
  authorizationUrl?: string;
  publicKey?: string;
  metadata?: Record<string, any>;
  onSuccess: (reference: string) => void | Promise<void>;
  onCancel: () => void;
  onFallbackRedirect?: () => void;
}

function isTestMode(): boolean {
  try {
    return import.meta.env?.MODE === 'test';
  } catch {
    return false;
  }
}

export function isUsablePaystackPublicKey(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const key = val.trim();
  if (!key || key.includes('REPLACE_WITH') || key.includes('placeholder')) return false;
  if (key.startsWith('pk_live_')) return true;
  if (isTestMode() && key.startsWith('pk_test_')) return true;
  return false;
}

export function getPaystackPublicKey(fallbackKey?: string): string {
  const runtimeInjected =
    typeof window !== 'undefined' ? window.__CDSURE_PAYSTACK_PUBLIC_KEY__ : undefined;
  const candidates = [import.meta.env?.PUBLIC_PAYSTACK_PUBLIC_KEY, runtimeInjected, fallbackKey];
  for (const raw of candidates) {
    if (isUsablePaystackPublicKey(raw)) {
      return raw.trim();
    }
  }
  return '';
}

export function getPaystackPublicKeyConfig(fallbackKey?: string): PaystackPublicKeyConfig {
  const key = getPaystackPublicKey(fallbackKey);
  if (!key) {
    return {
      valid: false,
      key: '',
      mode: 'unconfigured',
      error: 'Paystack public key is not configured. Please contact support.',
    };
  }
  return {
    valid: true,
    key,
    mode: key.startsWith('pk_test_') ? 'test' : 'live',
  };
}

export function getPaystackMode(): 'live' | 'test' | 'unconfigured' {
  return getPaystackPublicKeyConfig().mode;
}

export function isPaystackPublicKeyConfigured(): boolean {
  return getPaystackPublicKeyConfig().valid;
}

let inlineScriptPromise: Promise<boolean> | null = null;
const PAYSTACK_INLINE_V2_SRC = 'https://js.paystack.co/v2/inline.js';

export function loadPaystackInlineScript(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false);
  }
  if (
    window.PaystackPop &&
    (typeof window.PaystackPop === 'function' || typeof (window.PaystackPop as any).setup === 'function')
  ) {
    return Promise.resolve(true);
  }
  if (inlineScriptPromise) return inlineScriptPromise;

  inlineScriptPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${PAYSTACK_INLINE_V2_SRC}"]`
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean(window.PaystackPop)), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      setTimeout(() => resolve(Boolean(window.PaystackPop)), 4000);
      return;
    }

    const script = document.createElement('script');
    script.src = PAYSTACK_INLINE_V2_SRC;
    script.async = true;
    script.onload = () => resolve(Boolean(window.PaystackPop));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });

  return inlineScriptPromise;
}

export async function openPaystackInlineCheckout(
  params: PaystackInlineCheckoutParams
): Promise<{ opened: 'inline' | 'redirect' | 'error'; error?: string }> {
  const keyConfig = getPaystackPublicKeyConfig(params.publicKey);
  if (!keyConfig.valid) {
    return {
      opened: 'error',
      error: keyConfig.error || 'Paystack public key is not configured. Please contact support.',
    };
  }

  const loaded = await loadPaystackInlineScript();
  if (loaded && window.PaystackPop) {
    // Primary path: Paystack Inline V2 resumeTransaction using backend-generated access_code
    if (typeof window.PaystackPop === 'function') {
      try {
        const popup = new window.PaystackPop();
        if (params.accessCode && typeof popup.resumeTransaction === 'function') {
          let settled = false;
          popup.resumeTransaction(params.accessCode, {
            onSuccess: (transaction) => {
              if (settled) return;
              settled = true;
              const ref = transaction?.reference || params.reference;
              void params.onSuccess(ref);
            },
            onCancel: () => {
              if (settled) return;
              settled = true;
              params.onCancel();
            },
            onError: () => {
              if (settled) return;
              settled = true;
              if (params.authorizationUrl) {
                params.onFallbackRedirect?.();
                window.location.href = params.authorizationUrl;
              } else {
                params.onCancel();
              }
            },
          });
          return { opened: 'inline' };
        }

        if (typeof popup.newTransaction === 'function') {
          let settled = false;
          popup.newTransaction({
            key: keyConfig.key,
            email: params.email,
            amount: Math.round(params.amountInKobo),
            currency: 'NGN',
            reference: params.reference,
            metadata: params.metadata || {},
            onSuccess: (transaction) => {
              if (settled) return;
              settled = true;
              const ref = transaction?.reference || params.reference;
              void params.onSuccess(ref);
            },
            onCancel: () => {
              if (settled) return;
              settled = true;
              params.onCancel();
            },
            onError: () => {
              if (settled) return;
              settled = true;
              if (params.authorizationUrl) {
                params.onFallbackRedirect?.();
                window.location.href = params.authorizationUrl;
              } else {
                params.onCancel();
              }
            },
          });
          return { opened: 'inline' };
        }
      } catch {
        // Fall through to V1 or hosted checkout redirect below
      }
    }

    // Legacy V1 compatibility fallback if cached inline v1 is present
    if (typeof window.PaystackPop.setup === 'function' && !params.accessCode) {
      try {
        const handler = window.PaystackPop.setup({
          key: keyConfig.key,
          email: params.email,
          amount: Math.round(params.amountInKobo),
          currency: 'NGN',
          ref: params.reference,
          metadata: params.metadata || {},
          callback: (response) => {
            const ref = response?.reference || params.reference;
            void params.onSuccess(ref);
          },
          onClose: () => {
            params.onCancel();
          },
        });
        handler.openIframe();
        return { opened: 'inline' };
      } catch {
        // Fallback to hosted checkout below
      }
    }
  }

  if (params.authorizationUrl) {
    params.onFallbackRedirect?.();
    window.location.href = params.authorizationUrl;
    return { opened: 'redirect' };
  }

  return { opened: 'error', error: 'Unable to open Paystack checkout. Please try again.' };
}
