export function chainResourceKey(chainId: number): string {
  return `chain:${chainId}`;
}

export function launchResourceKey(chainId: number, tokenAddress: string): string {
  return `launch:${chainId}:${tokenAddress.toLowerCase()}`;
}

export function poolResourceKey(chainId: number, poolId: string): string {
  return `pool:${chainId}:${poolId.toLowerCase()}`;
}

export interface SseEventPayload {
  chainId: number;
  tokenAddress?: string;
  /** pool.changed only: the pool a swap landed in. */
  poolId?: string;
  /** pool.changed only: the pool's two currencies. */
  poolTokens?: readonly string[];
}

export function matchesResourceKeys(payload: SseEventPayload, resourceKeys: readonly string[]): boolean {
  if (resourceKeys.includes(chainResourceKey(payload.chainId))) return true;
  if (payload.tokenAddress !== undefined) {
    return resourceKeys.includes(launchResourceKey(payload.chainId, payload.tokenAddress));
  }
  // A pool.changed event carries poolId/poolTokens (no tokenAddress) — only refresh pool pages for
  // that exact pool, or launch pages whose token actually participates in that pool.
  if (payload.poolId !== undefined || payload.poolTokens !== undefined) {
    if (payload.poolId !== undefined && resourceKeys.includes(poolResourceKey(payload.chainId, payload.poolId))) {
      return true;
    }
    return (payload.poolTokens ?? []).some((token) =>
      resourceKeys.includes(launchResourceKey(payload.chainId, token)),
    );
  }
  // A chain-wide event (no tokenAddress or poolId — e.g. a coverage-only change) still matters to any
  // launch- or pool-scoped subscriber on that chain, since it can affect that page's coverage badge.
  const launchPrefix = `launch:${payload.chainId}:`;
  const poolPrefix = `pool:${payload.chainId}:`;
  return resourceKeys.some((key) => key.startsWith(launchPrefix) || key.startsWith(poolPrefix));
}
