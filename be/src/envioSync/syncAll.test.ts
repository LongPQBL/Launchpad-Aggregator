import { describe, expect, it, vi } from 'vitest';
import { STREAMS } from './incrementalCursor.js';

vi.mock('./incrementalCursor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./incrementalCursor.js')>();
  return { ...actual, detectEnvioRollback: vi.fn(async () => false) };
});
vi.mock('./incrementalRepair.js', () => ({
  repairEnvioWindow: vi.fn(async () => ({ changedLaunchKeys: [] })),
  recordRepairOutcome: vi.fn(async () => undefined),
}));
vi.mock('./envioDb.js', () => ({
  readEnvioProgress: vi.fn(async () => ({ processedBlock: 100n, headBlock: 200n })),
  recordEnvioChainProgress: vi.fn(async () => undefined),
}));
vi.mock('./incrementalSync.js', () => ({
  clearNonPonsCaches: vi.fn(),
  runTailPass: vi.fn(async () => ({ lane: 'tail', fence: 100n, results: {} })),
  runHistoryPass: vi.fn(async () => ({ lane: 'history', fence: 100n, results: {} })),
  retryUnresolvedEvents: vi.fn(async () => 0),
  syncSourceCoverage: vi.fn(async () => undefined),
}));

const { runIncrementalCycle } = await import('./syncAll.js');
const { recordEnvioChainProgress } = await import('./envioDb.js');
const { retryUnresolvedEvents, syncSourceCoverage } = await import('./incrementalSync.js');
const { detectEnvioRollback } = await import('./incrementalCursor.js');
const { repairEnvioWindow } = await import('./incrementalRepair.js');

describe('runIncrementalCycle unresolved-event retry', () => {
  it('retries unresolved events for every stream every cycle', async () => {
    vi.mocked(retryUnresolvedEvents).mockClear();
    await runIncrementalCycle({} as never, {} as never, 4663);
    expect(retryUnresolvedEvents).toHaveBeenCalledTimes(STREAMS.length);
    for (const stream of STREAMS) {
      expect(retryUnresolvedEvents).toHaveBeenCalledWith({}, {}, expect.objectContaining({ chainId: 4663, stream }));
    }
  });
});

describe('runIncrementalCycle source coverage advancement', () => {
  it('advances per-source coverage watermarks every cycle using the reported Envio head block', async () => {
    vi.mocked(syncSourceCoverage).mockClear();
    vi.mocked(recordEnvioChainProgress).mockClear();
    await runIncrementalCycle({} as never, {} as never, 4663);
    expect(syncSourceCoverage).toHaveBeenCalledWith({}, 4663, 200n);
    expect(recordEnvioChainProgress).toHaveBeenCalledWith({}, 4663, 200n);
    expect(vi.mocked(syncSourceCoverage).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(recordEnvioChainProgress).mock.invocationCallOrder[0]!);
  });

  it('does not advance envio_chain_progress on tail-only cycles before history confirms source coverage', async () => {
    vi.mocked(syncSourceCoverage).mockClear();
    vi.mocked(recordEnvioChainProgress).mockClear();
    await runIncrementalCycle({} as never, {} as never, 4663, { lanes: ['tail'] });
    expect(syncSourceCoverage).not.toHaveBeenCalled();
    expect(recordEnvioChainProgress).not.toHaveBeenCalled();
  });
});

describe('runIncrementalCycle proactive repair on a detected Envio rollback', () => {
  it('does not repair when no rollback is detected', async () => {
    vi.mocked(detectEnvioRollback).mockResolvedValueOnce(false);
    vi.mocked(repairEnvioWindow).mockClear();
    await runIncrementalCycle({} as never, {} as never, 4663);
    expect(repairEnvioWindow).not.toHaveBeenCalled();
  });

  it('repairs the window immediately on a detected rollback, before resuming normal append ingestion', async () => {
    vi.mocked(detectEnvioRollback).mockResolvedValueOnce(true);
    vi.mocked(repairEnvioWindow).mockClear();
    const { runTailPass } = await import('./incrementalSync.js');
    vi.mocked(runTailPass).mockClear();
    await runIncrementalCycle({} as never, {} as never, 4663);
    expect(detectEnvioRollback).toHaveBeenCalledWith({}, 4663, 100n, ['tail', 'history']);
    expect(repairEnvioWindow).toHaveBeenCalledWith({}, {}, expect.objectContaining({ chainId: 4663, fence: 100n }));
    const repairOrder = vi.mocked(repairEnvioWindow).mock.invocationCallOrder[0]!;
    const tailOrder = vi.mocked(runTailPass).mock.invocationCallOrder[0]!;
    expect(repairOrder).toBeLessThan(tailOrder);
  });

  it('scopes rollback detection to active lanes and delegates repair when onRollbackDetected is provided', async () => {
    vi.mocked(detectEnvioRollback).mockClear();
    vi.mocked(detectEnvioRollback).mockResolvedValueOnce(true);
    vi.mocked(repairEnvioWindow).mockClear();
    const onRollbackDetected = vi.fn();
    await runIncrementalCycle({} as never, {} as never, 4663, { lanes: ['history'], onRollbackDetected });
    expect(detectEnvioRollback).toHaveBeenCalledWith({}, 4663, 100n, ['history']);
    expect(onRollbackDetected).toHaveBeenCalledTimes(1);
    expect(repairEnvioWindow).not.toHaveBeenCalled();
  });
});
