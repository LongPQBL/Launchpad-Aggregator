'use client';

import Image from 'next/image';
import { useState } from 'react';
import { chainIcon, chainName } from '@/api/chains';
import { resolveLogoUrl } from '@/api/ipfs';
import { cn } from '@/lib/utils';

export interface TokenImageProps {
  logoUri: string | null;
  symbol: string;
  className?: string;
  /** True only for above-the-fold hero detail logos so they load eagerly with high fetch priority. */
  priority?: boolean;
}

// A failed/timed-out IPFS fetch must fall back to the placeholder, never a broken-image icon or an
// infinite spinner — tracked with local state since onError only fires after the browser already
// tried and failed to load the real image. Shared by TokenLogo (single token) and PoolLogo (two
// tokens, clipped to halves) so both get the same fallback/SSR-race handling.
export function TokenImage({ logoUri, symbol, className, priority = false }: TokenImageProps) {
  const [failed, setFailed] = useState(false);
  // Native ETH is not a token contract, so no API record carries its logo: use the bundled one.
  const resolved = logoUri === null && symbol === 'ETH' ? '/images/tokens/eth.svg' : resolveLogoUrl(logoUri);

  return resolved === null || failed ? (
    <span
      aria-hidden="true"
      className={cn('flex items-center justify-center bg-primary/10 text-sm text-brand-text', className)}
    >
      {symbol.charAt(0).toUpperCase()}
    </span>
  ) : (
    // eslint-disable-next-line @next/next/no-img-element -- a remote IPFS gateway URL, not a local asset Next's image optimizer can process
    <img
      src={resolved}
      alt="Token logo"
      // Logo URLs are chosen by whoever launched the token; never tell their server which page the visitor is on.
      referrerPolicy="no-referrer"
      decoding="async"
      loading={priority ? undefined : 'lazy'}
      fetchPriority={priority ? 'high' : undefined}
      className={cn('object-cover', className)}
      onError={() => setFailed(true)}
      // The server-rendered <img> can start loading from the raw HTML stream before React
      // hydrates and attaches onError; if it already failed by then, the native error event
      // fired too early for onError to ever catch it. This ref callback runs at mount/commit
      // time and checks for that already-settled failure directly (final-review Important 4).
      ref={(node) => {
        if (node && node.complete && node.naturalWidth === 0) setFailed(true);
      }}
    />
  );
}

export interface TokenLogoProps {
  logoUri: string | null;
  symbol: string;
  chainId?: number;
  size?: 'small' | 'default' | 'large' | 'swap' | 'detail' | 'transaction';
}

export function TokenLogo({ logoUri, symbol, chainId, size = 'default' }: TokenLogoProps) {
  const logoSize = size === 'detail' ? 'h-14 w-14 group-data-[compact=true]:h-10 group-data-[compact=true]:w-10' : size === 'large' ? 'h-14 w-14' : size === 'small' ? 'h-5 w-5' : size === 'transaction' ? 'h-[22px] w-[22px]' : size === 'swap' ? 'h-7 w-7' : 'h-8 w-8';
  const badgeSize = size === 'detail' ? 'h-[23px] w-[23px] group-data-[compact=true]:h-[17px] group-data-[compact=true]:w-[17px]' : size === 'large' ? 'h-5 w-5' : size === 'small' ? 'h-2.5 w-2.5' : size === 'transaction' ? 'h-3 w-3' : size === 'swap' ? 'h-3 w-3' : 'h-4 w-4';
  const badgeBorder = size === 'swap' ? 'border' : 'border-2';

  const badgeIcon = chainId === undefined ? undefined : chainIcon(chainId);

  return (
    <span className={`relative inline-flex ${logoSize} shrink-0`}>
      <TokenImage logoUri={logoUri} symbol={symbol} className={`${logoSize} rounded-full`} priority={size === 'detail'} />
      {badgeIcon && chainId !== undefined && (
        <Image
          src={badgeIcon}
          alt={chainName(chainId)}
          aria-hidden="true"
          width={16}
          height={16}
          unoptimized
          className={`absolute -bottom-0.5 -right-0.5 ${badgeSize} rounded-full ${badgeBorder} border-card bg-card`}
        />
      )}
    </span>
  );
}
