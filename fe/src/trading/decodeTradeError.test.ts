import { BaseError, ContractFunctionRevertedError } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeTradeError } from './decodeTradeError';

function revertError(errorName: string) {
  const inner = new ContractFunctionRevertedError({
    abi: [{ type: 'error', name: errorName, inputs: [] }],
    data: undefined,
    functionName: 'buy',
  });
  // ContractFunctionRevertedError only infers data.errorName when it can decode raw revert data;
  // for a test we set it directly since we're exercising decodeTradeError, not viem's own decoder.
  Object.defineProperty(inner, 'data', { value: { errorName, args: [] } });
  return new BaseError('execution reverted', { cause: inner });
}

// A standard Solidity `require(condition, "reason")` revert decodes with errorName literally
// 'Error' (the canonical name for the built-in Error(string) selector) and the human-readable
// text on `.reason` instead of `.data.errorName` — simulate that shape directly, same technique
// as revertError() above.
function revertErrorWithReason(reason: string) {
  const inner = new ContractFunctionRevertedError({
    abi: [{ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }],
    data: undefined,
    functionName: 'buy',
  });
  Object.defineProperty(inner, 'data', { value: { errorName: 'Error', args: [reason] } });
  Object.defineProperty(inner, 'reason', { value: reason });
  return new BaseError('execution reverted', { cause: inner });
}

// A Solidity Panic(uint256) revert (assert failures, arithmetic overflow, etc.) decodes with
// errorName literally 'Panic' — viem itself already resolves the human-readable reason onto
// `.reason` from the panic code, same shape as the string-reason Error(string) case above.
function revertErrorWithPanicReason(reason: string) {
  const inner = new ContractFunctionRevertedError({
    abi: [{ type: 'error', name: 'Panic', inputs: [{ type: 'uint256' }] }],
    data: undefined,
    functionName: 'buy',
  });
  Object.defineProperty(inner, 'data', { value: { errorName: 'Panic', args: [17n] } });
  Object.defineProperty(inner, 'reason', { value: reason });
  return new BaseError('execution reverted', { cause: inner });
}

describe('decodeTradeError', () => {
  it('maps CurveGraduated to a plain-language message', () => {
    expect(decodeTradeError(revertError('CurveGraduated'))).toBe(
      'This token has already graduated off the bonding curve — trade it on its pool instead.',
    );
  });

  it('maps UnexpectedNativeValue to a plain-language message', () => {
    expect(decodeTradeError(revertError('UnexpectedNativeValue'))).toBe(
      'This trade does not accept native ETH — check the quote asset for this launch.',
    );
  });

  it('falls back to the revert name for an unrecognized custom error', () => {
    expect(decodeTradeError(revertError('SlippageExceeded'))).toBe('Transaction would fail: SlippageExceeded');
  });

  it('surfaces the real string reason for a standard Error(string) revert, instead of the literal useless "Error"', () => {
    const message = decodeTradeError(revertErrorWithReason('STF'));
    expect(message).not.toBe('Transaction would fail: Error');
    expect(message).toContain('STF');
  });

  it('surfaces the real panic reason for a Panic(uint256) revert, instead of the useless literal "Panic"', () => {
    const message = decodeTradeError(revertErrorWithPanicReason('Arithmetic operation resulted in underflow or overflow.'));
    expect(message).not.toBe('Transaction would fail: Panic');
    expect(message).toContain('underflow or overflow');
  });

  it('falls back to a plain Error message for a non-viem error', () => {
    expect(decodeTradeError(new Error('network request failed'))).toBe('network request failed');
  });

  it('falls back to a generic message for a non-Error value', () => {
    expect(decodeTradeError('not an error')).toBe('Unknown error');
  });

  it('maps Uniswap V4/Universal Router slippage, deadline, custom-hook selector, and EIP-1193 rejection codes to clear messages', () => {
    expect(decodeTradeError(revertError('V4TooLittleReceived'))).toContain('slippage');
    expect(decodeTradeError(revertError('TransactionDeadlinePassed'))).toContain('deadline');
    expect(decodeTradeError(revertError('NotEnoughLiquidity'))).toContain('liquidity');
    const hookInner = new ContractFunctionRevertedError({ abi: [], data: '0x6190b2b0', functionName: 'quoteExactInputSingle' });
    Object.defineProperty(hookInner, 'signature', { value: '0x6190b2b0' });
    expect(decodeTradeError(new BaseError('execution reverted', { cause: hookInner }))).toContain('custom hook');
    expect(decodeTradeError({ code: 4001 })).toBe('User rejected the request.');
    expect(decodeTradeError({ code: 'ACTION_REJECTED' })).toBe('User rejected the request.');
  });
});
