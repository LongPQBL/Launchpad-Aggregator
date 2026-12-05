'use client';

import { useQuery } from '@tanstack/react-query';
import { usePublicClient } from 'wagmi';
import type { Abi, Address } from 'viem';
import { DEFAULT_CHAIN_ID } from '@/api/chains';

interface QuoterSimulationParams {
  address: Address | undefined;
  abi: Abi;
  functionName: string;
  args: readonly unknown[] | undefined;
  enabled: boolean;
  chainId?: number;
}

const keyOf = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v));

/**
 * Simulates a quoter call on the public client. wagmi's own useSimulateContract stays disabled until a wallet connector is
 * connected, but the V3/V4 quoters need no account, so a visitor with no wallet still gets a quote.
 */
export function useQuoterSimulation<TResult>({ address, abi, functionName, args, enabled, chainId = DEFAULT_CHAIN_ID }: QuoterSimulationParams) {
  const client = usePublicClient({ chainId });
  return useQuery({
    queryKey: ['quoter-simulation', chainId, address?.toLowerCase() ?? null, functionName, keyOf(args)],
    enabled: enabled && Boolean(client) && Boolean(address) && args !== undefined,
    retry: 1,
    queryFn: async () => {
      const { result } = await client!.simulateContract({ address: address!, abi, functionName, args } as never);
      return { result: result as TResult };
    },
  });
}
