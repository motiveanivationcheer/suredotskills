// Polyfill MessageChannel & MessagePort before React/react-dom loads in Cloudflare Workers runtime
if (typeof globalThis.MessageChannel === 'undefined') {
  class PolyfillMessagePort {
    onmessage = null;
    _other = null;
    postMessage(data) {
      const target = this._other;
      if (target && typeof target.onmessage === 'function') {
        queueMicrotask(() => target.onmessage({ data }));
      }
    }
    start() {}
    close() {
      this.onmessage = null;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  // @ts-ignore
  globalThis.MessagePort = globalThis.MessagePort || PolyfillMessagePort;
  // @ts-ignore
  globalThis.MessageChannel = class MessageChannel {
    constructor() {
      this.port1 = new PolyfillMessagePort();
      this.port2 = new PolyfillMessagePort();
      this.port1._other = this.port2;
      this.port2._other = this.port1;
    }
  };
}

import { defineConfig, envField } from 'astro/config';
import react from '@astrojs/react';
import tailwind from '@astrojs/tailwind';
import cloudflare from '@astrojs/cloudflare';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { devApiPlugin } from './src/server/devApiMiddleware';

try {
  const envPath = path.resolve('./.env');
  const parsedEnv = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath, 'utf8')) : {};
  for (const key of [
    'ADMIN_EMAILS',
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY',
    'CLOUDINARY_API_SECRET',
    'FIREBASE_PROJECT_ID',
    'PAYSTACK_SECRET_KEY',
    'PUBLIC_PAYSTACK_PUBLIC_KEY',
  ]) {
    const cur = (process.env[key] || '').trim();
    const fromEnv = (parsedEnv[key] || '').trim();
    const isPlaceholderOrTest =
      !cur ||
      cur.includes('placeholder') ||
      cur.includes('REPLACE_WITH') ||
      cur.startsWith('sk_test_') ||
      cur.startsWith('pk_test_');
    if (
      isPlaceholderOrTest &&
      fromEnv &&
      !fromEnv.includes('REPLACE_WITH') &&
      !fromEnv.includes('placeholder') &&
      !fromEnv.startsWith('sk_test_') &&
      !fromEnv.startsWith('pk_test_')
    ) {
      process.env[key] = fromEnv;
    }
  }
} catch {
  // Safe fallback
}

const WORKER_POLYFILL_BANNER = `globalThis.process ??= {}; globalThis.process.env ??= {};
if (typeof globalThis.MessageChannel === "undefined") {
  class _MP { constructor() { this.onmessage = null; this._o = null; } postMessage(d) { const t = this._o; if (t && typeof t.onmessage === "function") queueMicrotask(() => t.onmessage({ data: d })); } start() {} close() { this.onmessage = null; } addEventListener() {} removeEventListener() {} }
  globalThis.MessagePort = globalThis.MessagePort || _MP;
  globalThis.MessageChannel = class MessageChannel { constructor() { this.port1 = new _MP(); this.port2 = new _MP(); this.port1._o = this.port2; this.port2._o = this.port1; } };
}`;

export default defineConfig({
  output: 'server',
  env: {
    schema: {
      PUBLIC_PAYSTACK_PUBLIC_KEY: envField.string({
        context: 'client',
        access: 'public',
        optional: true,
      }),
      PAYSTACK_SECRET_KEY: envField.string({
        context: 'server',
        access: 'secret',
        optional: true,
      }),
      FIREBASE_PROJECT_ID: envField.string({
        context: 'server',
        access: 'public',
        optional: true,
        default: 'cdsure-c360f',
      }),
    },
  },
  devToolbar: {
    enabled: false,
  },
  session: {
    driver: 'memory',
  },
  adapter: cloudflare({
    platformProxy: { enabled: true },
    imageService: 'passthrough',
  }),
  integrations: [
    react(),
    tailwind({
      applyBaseStyles: false,
    }),
  ],
  vite: {
    server: {
      hmr: false,
      allowedHosts: true,
    },
    envPrefix: ['PUBLIC_', 'VITE_'],
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
      ],
      esbuildOptions: {
        define: {
          'process.env.NODE_ENV': JSON.stringify(
            process.argv.includes('dev') ? 'development' : 'production'
          ),
        },
      },
    },
    ssr: {
      noExternal: process.argv.includes('dev') ? [] : ['react-dom'],
    },
    build: {
      rollupOptions: {
        output: {
          banner: WORKER_POLYFILL_BANNER,
        },
      },
    },
    plugins: [devApiPlugin()],
    resolve: {
      alias: {
        '@': path.resolve('./src'),
      },
    },
  },
  server: {
    port: 3000,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
