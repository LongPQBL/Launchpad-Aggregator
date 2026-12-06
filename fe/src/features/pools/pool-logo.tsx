import Image from 'next/image';
import { chainIcon, chainName } from '@/api/chains';
import { TokenImage } from '@/features/launches/token-logo';

export interface PoolLogoToken {
  logoUri: string | null;
  symbol: string;
}

export interface PoolLogoProps {
  token0: PoolLogoToken;
  token1: PoolLogoToken;
  chainId?: number;
  /** 'small' is for list rows; 'detail' is the responsive page header size. */
  size?: 'default' | 'small' | 'detail';
}

// token0 renders in front (caller passes whichever side is currently "displayed" first, so
// flipping the pair swaps which logo sits on top), token1 behind and offset right — two full
// circles stacked like a coin pile (Uniswap's pair-icon convention), not a split circle. There is no
// outline ring (in the dark theme it read as a black border); each circle sits on an opaque background so a
// translucent placeholder letter does not show the other logo through it.
export function PoolLogo({ token0, token1, chainId, size = 'default' }: PoolLogoProps) {
  const small = size === 'small';
  const detail = size === 'detail';
  const circle = small ? 'h-8 w-8' : detail ? 'h-14 w-14 group-data-[compact=true]:h-10 group-data-[compact=true]:w-10' : 'h-12 w-12';
  const logoStack = small ? 'h-8 w-[54px]' : detail ? 'h-14 w-[90px] group-data-[compact=true]:h-10 group-data-[compact=true]:w-[66px]' : 'h-12 w-[78px]';
  const secondLogoOffset = small ? 'left-[22px]' : detail ? 'left-[34px] group-data-[compact=true]:left-[26px]' : 'left-[30px]';
  const badge = small ? 'h-4 w-4' : detail ? 'h-[23px] w-[23px] group-data-[compact=true]:h-[17px] group-data-[compact=true]:w-[17px]' : 'h-4 w-4';
  const badgeIcon = chainId === undefined ? undefined : chainIcon(chainId);
  return (
    <span className={`relative inline-flex shrink-0 ${logoStack}`}>
      <span className={`absolute ${secondLogoOffset} top-0 ${circle} overflow-hidden rounded-full bg-card ring-2 ring-card`}>
        <TokenImage logoUri={token1.logoUri} symbol={token1.symbol} className={circle} priority={detail} />
      </span>
      <span className={`absolute left-0 top-0 ${circle} overflow-hidden rounded-full bg-card ring-2 ring-card`}>
        <TokenImage logoUri={token0.logoUri} symbol={token0.symbol} className={circle} priority={detail} />
      </span>
      {badgeIcon && chainId !== undefined && (
        <Image
          src={badgeIcon}
          alt={chainName(chainId)}
          width={16}
          height={16}
          unoptimized
          className={`absolute -bottom-0.5 -right-0.5 z-10 ${badge} rounded-full border-2 border-card bg-card`}
        />
      )}
    </span>
  );
}
