import { encodeAbiParameters, isAddress, keccak256, parseAbi, type Address } from 'viem';
import { DEFAULT_CHAIN_ID } from '../chains/registry.js';
import { getLaunchpadV4Hook } from '../launchpads/registry.js';
import { readLensSnapshot } from '../pools/lens.js';

const DYNAMIC_FEE_FLAG = 0x800000;

const curveAbi = parseAbi(['function realQuoteReserve() view returns (uint256)']);
const v3Abi = parseAbi([
  'function token0() view returns (address)', 'function token1() view returns (address)',
  'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);

export interface TvlReadClient {
  readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string;
    args?: readonly unknown[]; blockNumber: bigint; gas?: bigint }): Promise<unknown>;
  chain?: { id: number } | undefined;
}

export interface VenueAmountInput {
  chainId?: number;
  platform?: string;
  protocolVersion?: string;
  kind: 'curve' | 'v3_pool' | 'v4_pool'; ref: string; token: string; quote: string;
  blockNumber: bigint; v4PoolFee?: number | null; v4TickSpacing?: number | null; v4Hooks?: string | null;
}

export interface VenueAmounts {
  tokenRaw: bigint; quoteRaw: bigint; blockNumber: bigint;
  basis: 'curve_real_quote' | 'pool_custody' | 'pool_principal';
  sqrtPriceX96: bigint | null;
  tokenIsCurrency0: boolean | null;
}

function isAmount(value: unknown): value is bigint { return typeof value === 'bigint' && value >= 0n; }

export async function readVenueAmounts(client: TvlReadClient, input: VenueAmountInput): Promise<VenueAmounts | null> {
  if (!isAddress(input.token) || !isAddress(input.quote) || input.token.toLowerCase() === input.quote.toLowerCase()) return null;
  if (input.chainId !== undefined && client.chain !== undefined && client.chain.id !== input.chainId) return null;
  const token = input.token.toLowerCase() as Address;
  const quote = input.quote.toLowerCase() as Address;
  const at = input.blockNumber;
  try {
    if (input.kind === 'curve') {
      if (!isAddress(input.ref)) return null;
      const quoteRaw = await client.readContract({ address: input.ref as Address, abi: curveAbi,
        functionName: 'realQuoteReserve', blockNumber: at });
      return isAmount(quoteRaw) ? { tokenRaw: 0n, quoteRaw, blockNumber: at,
        basis: 'curve_real_quote', sqrtPriceX96: null, tokenIsCurrency0: null } : null;
    }
    if (input.kind === 'v3_pool') {
      if (!isAddress(input.ref) || quote === '0x0000000000000000000000000000000000000000') return null;
      const pool = input.ref as Address;
      const [token0, token1, slot0, tokenRaw, quoteRaw] = await Promise.all([
        client.readContract({ address: pool, abi: v3Abi, functionName: 'token0', blockNumber: at }),
        client.readContract({ address: pool, abi: v3Abi, functionName: 'token1', blockNumber: at }),
        client.readContract({ address: pool, abi: v3Abi, functionName: 'slot0', blockNumber: at }),
        client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pool], blockNumber: at }),
        client.readContract({ address: quote, abi: erc20Abi, functionName: 'balanceOf', args: [pool], blockNumber: at }),
      ]);
      if (typeof token0 !== 'string' || typeof token1 !== 'string'
        || !((token0.toLowerCase() === token && token1.toLowerCase() === quote)
          || (token0.toLowerCase() === quote && token1.toLowerCase() === token))
        || !Array.isArray(slot0) || typeof slot0[0] !== 'bigint'
        || slot0[0] <= 0n || !isAmount(tokenRaw) || !isAmount(quoteRaw)) return null;
      return { tokenRaw, quoteRaw, blockNumber: at, basis: 'pool_custody', sqrtPriceX96: slot0[0],
        tokenIsCurrency0: token0.toLowerCase() === token };
    }
    if (input.kind === 'v4_pool') {
      const chainId = input.chainId ?? client.chain?.id ?? DEFAULT_CHAIN_ID;
      const platform = input.platform ?? 'pons';
      const hooks = (input.v4Hooks ?? getLaunchpadV4Hook(platform, chainId, input.protocolVersion))?.toLowerCase();
      const fee = input.v4PoolFee;
      const spacing = input.v4TickSpacing;
      const isPonsV2 = platform === 'pons' && (input.protocolVersion === undefined || input.protocolVersion === 'v2');
      const validFee = typeof fee === 'number' && Number.isInteger(fee)
        && (isPonsV2 ? fee === 0 : (fee >= 0 && (fee <= 1_000_000 || fee === DYNAMIC_FEE_FLAG)));
      if (!hooks || !isAddress(hooks) || !validFee || typeof spacing !== 'number' || !Number.isInteger(spacing) || spacing <= 0 || spacing > 0x7fffff) return null;
      const [currency0, currency1] = token < quote ? [token, quote] : [quote, token];
      const poolId = keccak256(encodeAbiParameters([
        { type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' },
      ], [currency0, currency1, fee, spacing, hooks as Address]));
      if (poolId.toLowerCase() !== input.ref.toLowerCase()) return null;
      const snapshot = await readLensSnapshot(client, {
        chainId, currency0, currency1, fee, tick_spacing: spacing, hooks,
      }, at);
      if (!snapshot) return null;
      return { tokenRaw: token === currency0 ? snapshot.coreAmount0 : snapshot.coreAmount1,
        quoteRaw: quote === currency0 ? snapshot.coreAmount0 : snapshot.coreAmount1,
        blockNumber: at, basis: 'pool_principal', sqrtPriceX96: snapshot.sqrtPriceX96,
        tokenIsCurrency0: token === currency0 };
    }
  } catch { return null; }
  return null;
}
