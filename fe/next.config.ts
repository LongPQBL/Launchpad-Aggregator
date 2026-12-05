import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Playwright builds into its own directory so it can run next to a dev server that already holds the lock on `.next`.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // Playwright/manual local checks load the dev server via 127.0.0.1; without this, Next blocks
  // its own HMR dev-resource requests from that origin (cosmetic in prod, noisy in dev logs).
  allowedDevOrigins: ['127.0.0.1'],
  poweredByHeader: false,
  experimental: {
    agentUpgrade: 'security',
  },
  async headers() {
    const securityHeaders = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
      { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
      { key: 'X-DNS-Prefetch-Control', value: 'off' },
      ...(process.env.NODE_ENV === 'production'
        ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
        : []),
      // Content-Security-Policy is set per request (with a nonce) in src/proxy.ts.
    ];
    return [{
      source: '/:path*',
      headers: securityHeaders,
    }];
  },
};

export default nextConfig;
