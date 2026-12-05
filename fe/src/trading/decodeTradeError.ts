import { BaseError, ContractFunctionRevertedError } from 'viem';

// Confirmed custom errors decoded on Robinhood Chain across Pons bonding curves, Uniswap V4 Quoter,
// and Universal Router 2.1.2. Unrecognized custom errors fall back to their revert name.
const KNOWN_ERRORS: Record<string, string> = {
  CurveGraduated: 'This token has already graduated off the bonding curve — trade it on its pool instead.',
  UnexpectedNativeValue: 'This trade does not accept native ETH — check the quote asset for this launch.',
  V4TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  V3TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  V2TooLittleReceived: 'Price moved beyond your slippage tolerance — try increasing slippage or retrying.',
  TransactionDeadlinePassed: 'Transaction deadline expired before confirmation — try submitting again.',
  NotEnoughLiquidity: 'Not enough liquidity in this pool for the entered amount.',
  PoolNotInitialized: 'This pool is not initialized yet.',
  UnexpectedRevertBytes: 'This pool uses a custom hook or has insufficient liquidity for this quote.',
};

// Confirmed 4-byte selectors that may arrive undecoded when not listed on the caller ABI.
const KNOWN_SELECTORS: Record<string, string> = {
  '0x6190b2b0': KNOWN_ERRORS.UnexpectedRevertBytes,
  '0x486aa307': KNOWN_ERRORS.PoolNotInitialized,
  '0x4323a555': KNOWN_ERRORS.NotEnoughLiquidity,
  '0x5bf6f916': KNOWN_ERRORS.TransactionDeadlinePassed,
};

function isUserRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 4001 || code === 'ACTION_REJECTED') return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error ? isUserRejection(cause) : false;
}

export function decodeTradeError(error: unknown): string {
  if (error instanceof BaseError) {
    const revertError = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revertError instanceof ContractFunctionRevertedError) {
      const errorName = revertError.data?.errorName;
      // A standard Solidity `require(condition, "reason")` revert decodes with errorName
      // literally 'Error' (the canonical name for the built-in Error(string) selector) — the
      // actual human-readable reason lives on `.reason` instead, not in the known-custom-errors
      // map. Without this branch the fallback below would discard it and show the useless
      // literal string "Transaction would fail: Error".
      // A Panic(uint256) revert (assert failures, arithmetic overflow, etc.) decodes with
      // errorName literally 'Panic' — viem itself already resolves the human-readable reason
      // (e.g. "Arithmetic operation resulted in underflow or overflow.") onto `.reason` from the
      // panic code, same shape as the Error(string) case just below.
      if ((errorName === 'Error' || errorName === 'Panic') && revertError.reason) {
        return `Transaction would fail: ${revertError.reason}`;
      }
      if (errorName) return KNOWN_ERRORS[errorName] ?? `Transaction would fail: ${errorName}`;
      const sig = revertError.signature?.toLowerCase();
      if (sig && KNOWN_SELECTORS[sig]) return KNOWN_SELECTORS[sig];
    }
    return error.shortMessage;
  }
  if (error instanceof Error) return error.message;
  if (isUserRejection(error)) return 'User rejected the request.';
  return 'Unknown error';
}
