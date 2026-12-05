import { BaseError, ContractFunctionRevertedError, RawContractError } from 'viem';

// Confirmed custom errors decoded on Robinhood Chain across Pons bonding curves, Uniswap V4 Quoter,
// Permit2, and Universal Router 2.1.2. Unrecognized custom errors fall back to their revert name.
const KNOWN_ERRORS: Record<string, string> = {
  CurveGraduated: 'This token has already graduated off the bonding curve — trade it on its pool instead.',
  UnexpectedNativeValue: 'This trade does not accept native ETH — check the quote asset for this launch.',
  V4TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  V3TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  V2TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  TransactionDeadlinePassed: 'Transaction deadline expired before confirmation — try submitting again.',
  InvalidNonce: 'Permit signature nonce changed — please sign and submit again.',
  SignatureExpired: 'Permit signature expired before confirmation — please sign and submit again.',
  AllowanceExpired: 'Permit2 allowance expired — please sign a fresh permit and retry.',
  InsufficientAllowance: 'Insufficient token allowance — please approve and retry.',
  NotEnoughLiquidity: 'Not enough liquidity in this pool for the entered amount.',
  PoolNotInitialized: 'This pool is not initialized yet.',
  UnexpectedRevertBytes: 'This pool uses a custom hook or has insufficient liquidity for this quote.',
};

// Keccak-256 verified 4-byte selectors for reverts that may arrive undecoded (e.g. raw client.call
// or inner bytes wrapped inside Universal Router's ExecutionFailed(uint256,bytes)).
const KNOWN_SELECTORS: Record<string, string> = {
  '0x025ac17e': KNOWN_ERRORS.CurveGraduated,
  '0xe0aeda7d': KNOWN_ERRORS.UnexpectedNativeValue,
  '0x8b063d73': KNOWN_ERRORS.V4TooLittleReceived,
  '0x39d35496': KNOWN_ERRORS.V3TooLittleReceived,
  '0x849eaf98': KNOWN_ERRORS.V2TooLittleReceived,
  '0x5bf6f916': KNOWN_ERRORS.TransactionDeadlinePassed,
  '0x756688fe': KNOWN_ERRORS.InvalidNonce,
  '0xcd21db4f': KNOWN_ERRORS.SignatureExpired,
  '0xd81b2f2e': KNOWN_ERRORS.AllowanceExpired,
  '0xf96fb071': KNOWN_ERRORS.InsufficientAllowance,
  '0x486aa307': KNOWN_ERRORS.PoolNotInitialized,
  '0x4323a555': KNOWN_ERRORS.NotEnoughLiquidity,
  '0x7a5ed734': KNOWN_ERRORS.NotEnoughLiquidity,
  '0x6190b2b0': KNOWN_ERRORS.UnexpectedRevertBytes,
};

function decodeSelectorFromHex(data: unknown): string | null {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) return null;
  return KNOWN_SELECTORS[data.slice(0, 10).toLowerCase()] ?? null;
}

function isUserRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { code?: unknown; name?: unknown; cause?: unknown };
  if (rec.code === 4001 || rec.code === 'ACTION_REJECTED' || rec.name === 'UserRejectedRequestError') return true;
  return rec.cause !== undefined && rec.cause !== error ? isUserRejection(rec.cause) : false;
}

export function decodeTradeError(error: unknown): string {
  // Check wallet user rejections FIRST before BaseError/Error fallbacks so MetaMask/EIP-1193
  // Error objects carrying code 4001 or 'ACTION_REJECTED' always normalize cleanly.
  if (isUserRejection(error)) return 'User rejected the request.';
  if (error instanceof BaseError) {
    const revertError = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revertError instanceof ContractFunctionRevertedError) {
      const errorName = revertError.data?.errorName;
      if ((errorName === 'Error' || errorName === 'Panic') && revertError.reason) {
        return `Transaction would fail: ${revertError.reason}`;
      }
      // Universal Router wraps sub-command reverts in ExecutionFailed(uint256 commandIndex, bytes message).
      if (errorName === 'ExecutionFailed') {
        const innerBytes = revertError.data?.args?.[1];
        const decodedInner = decodeSelectorFromHex(innerBytes);
        if (decodedInner) return decodedInner;
      }
      if (errorName) return KNOWN_ERRORS[errorName] ?? `Transaction would fail: ${errorName}`;
      const fromSig = decodeSelectorFromHex(revertError.signature ?? revertError.raw);
      if (fromSig) return fromSig;
    }
    const rawError = error.walk((e) => e instanceof RawContractError);
    if (rawError instanceof RawContractError) {
      const fromRaw = decodeSelectorFromHex(rawError.data);
      if (fromRaw) return fromRaw;
    }
    return error.shortMessage;
  }
  if (error instanceof Error) return error.message;
  return 'Unknown error';
}
