'use client';

import { useId, useState, type ReactNode } from 'react';
import { formatUsdPrice } from '@/api/format';
import { DOTTED_BACKGROUND_STYLE } from '@/components/chart-decor';
import { formatLevel } from './depth-view';
import type { CurvePoint, CurveShape } from './curve-shape';

const GREEN = '#22c55e';
const WIDTH = 800;
const HEIGHT = 320;
const AXIS = 28;
const TOP = 26;
const LEFT = 12;
const RIGHT = 12;

function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toFixed(0);
}

/**
 * A bonding curve drawn as price against graduation progress: the solid, filled part is what has already been bought, the dashed
 * part is what is left until the curve graduates to its Uniswap pool.
 */
export function CurveShapeView({ shape, baseSymbol, quoteSymbol, quoteUsd = null, trailing }: {
  shape: CurveShape; baseSymbol: string; quoteSymbol: string;
  /** USD per quote unit; when known, prices and paid-in amounts are shown in USD (the quote asset only when it is not). */
  quoteUsd?: number | null; trailing?: ReactNode;
}) {
  const gradient = useId();
  const [hover, setHover] = useState<CurvePoint | null>(null);
  const rate = quoteUsd !== null && Number.isFinite(quoteUsd) && quoteUsd > 0 ? quoteUsd : null;
  const money = (value: number) => rate === null ? `${formatLevel(value)} ${quoteSymbol}` : formatUsdPrice(String(value * rate));
  const paidInMoney = (value: number) => {
    if (rate === null) return `${formatLevel(value)} ${quoteSymbol}`;
    const usd = value * rate;
    if (!Number.isFinite(usd) || usd < 1e-6) return '$0.00';
    if (usd < 0.01) return '<$0.01';
    return `$${formatLevel(usd)}`;
  };
  const level = (value: number) => rate === null ? formatLevel(value) : formatUsdPrice(String(value * rate));
  const { points, current, graduation } = shape;
  const yMax = graduation.price * 1.05 || 1;
  const x = (progress: number) => LEFT + progress * (WIDTH - LEFT - RIGHT);
  const y = (price: number) => HEIGHT - AXIS - (price / yMax) * (HEIGHT - AXIS - TOP);
  const base = HEIGHT - AXIS;
  const path = (items: readonly CurvePoint[]) => items.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.progress)},${y(point.price)}`).join(' ');
  const done = [...points.filter((point) => point.progress < current.progress), current];
  const left = points.filter((point) => point.progress > current.progress);
  const ahead = [current, ...left, graduation];
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * yMax);
  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const progress = Math.min(1, Math.max(0, ((event.clientX - box.left) / box.width * WIDTH - LEFT) / (WIDTH - LEFT - RIGHT)));
    setHover(points.reduce((best, point) => Math.abs(point.progress - progress) < Math.abs(best.progress - progress) ? point : best, points[0]!));
  };
  const shown = hover ?? current;
  // Keep "Now" label clear of the right-aligned "Graduates" callout when progress approaches 100%.
  const nowLabelLeft = current.progress >= 0.75;
  const nowX = x(current.progress);
  const nowY = y(current.price);
  return (
    <section aria-label="Bonding curve">
      <div className="mb-2 min-h-20" data-testid="curve-shape-readout">
        <p className="text-2xl tabular-nums">{money(shown.price)}</p>
        <p className="text-sm text-muted-foreground tabular-nums">
          {hover ? 'At' : 'Now at'} {(shown.progress * 100).toFixed(1)}% of graduation · {paidInMoney(shown.quotePaidIn)} paid in
          {shown.tokensSold === null ? '' : ` · ${formatTokens(shown.tokensSold)} ${baseSymbol} sold`}
        </p>
      </div>
      <div className="relative overflow-hidden rounded-lg border border-border/60" style={DOTTED_BACKGROUND_STYLE}>
        <svg role="img" aria-label="Bonding curve chart" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-80 w-full" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={GREEN} stopOpacity="0.35" /><stop offset="1" stopColor={GREEN} stopOpacity="0" /></linearGradient>
          </defs>
          {yTicks.map((tick, index) => index < yTicks.length - 1 && <g key={index}>
            <line x1={LEFT} x2={WIDTH - RIGHT} y1={y(tick)} y2={y(tick)} stroke="var(--chart-axis-border, #27272a)" strokeWidth="1" />
            {index > 0 && <text x={WIDTH - RIGHT - 4} y={y(tick) - 4} textAnchor="end" fill="var(--chart-axis-text, #a1a1aa)" fontSize="11">{level(tick)}</text>}
          </g>)}
          <path data-testid="curve-done-area" d={`${path(done)} L${nowX},${base} L${x(0)},${base} Z`} fill={`url(#${gradient})`} />
          <path data-testid="curve-done" d={path(done)} fill="none" stroke={GREEN} strokeWidth="2.5" strokeLinejoin="round" />
          <path data-testid="curve-ahead" d={path(ahead)} fill="none" stroke={GREEN} strokeWidth="2" strokeDasharray="6 5" strokeLinejoin="round" opacity="0.7" />
          <line x1={nowX} x2={nowX} y1={nowY} y2={base} stroke="var(--chart-axis-text, #52525b)" strokeDasharray="3 3" opacity="0.65" />
          <circle data-testid="curve-now" cx={nowX} cy={nowY} r="5" fill={GREEN} stroke="var(--chart-bg, #0a0a0b)" strokeWidth="2" />
          <text x={nowLabelLeft ? nowX - 10 : Math.min(WIDTH - RIGHT - 40, nowX + 10)} y={Math.max(TOP + 10, nowY - 10)} textAnchor={nowLabelLeft ? 'end' : 'start'} fill="var(--color-foreground, #16181d)" fontSize="11" fontWeight="600">Now</text>
          <circle data-testid="curve-graduation" cx={x(1)} cy={y(graduation.price)} r="4" fill="var(--chart-bg, #0a0a0b)" stroke={GREEN} strokeWidth="2" />
          <text x={x(1) - 10} y={Math.max(15, y(graduation.price) - 8)} textAnchor="end" fill="var(--chart-axis-text, #a1a1aa)" fontSize="11">Graduates · {level(graduation.price)}</text>
          {hover && <><line x1={x(hover.progress)} x2={x(hover.progress)} y1={TOP} y2={base} stroke="var(--chart-axis-text, #52525b)" strokeDasharray="3 3" opacity="0.75" /><circle cx={x(hover.progress)} cy={y(hover.price)} r="4" fill={GREEN} stroke="var(--chart-bg, #0a0a0b)" strokeWidth="2" /></>}
          {[0, 0.25, 0.5, 0.75, 1].map((tick, index) => <text key={tick} x={Math.min(WIDTH - RIGHT, Math.max(LEFT, x(tick)))} y={HEIGHT - 8} textAnchor={index === 0 ? 'start' : index === 4 ? 'end' : 'middle'} fill="var(--chart-axis-text, #a1a1aa)" fontSize="11">{tick * 100}%</text>)}
        </svg>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">{trailing}</div>
    </section>
  );
}
