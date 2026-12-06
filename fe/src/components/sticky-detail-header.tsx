'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function StickyDetailHeader({ children, className }: { children: ReactNode; className?: string }) {
  const headerRef = useRef<HTMLDivElement>(null);
  const appHeaderHeightRef = useRef(60);
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    let rafId: number | null = null;
    const readHeaderHeight = () => {
      appHeaderHeightRef.current =
        Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-header-height')) || 60;
    };
    const updateCompactState = () => {
      rafId = null;
      const top = headerRef.current?.getBoundingClientRect().top;
      setCompact(top !== undefined && top <= appHeaderHeightRef.current);
    };
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateCompactState);
    };
    const onResize = () => {
      readHeaderHeight();
      updateCompactState();
    };

    readHeaderHeight();
    updateCompactState();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  return (
    <div
      ref={headerRef}
      data-compact={compact}
      style={{ top: 'var(--app-header-height, 60px)' }}
      className={cn('group sticky z-40 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80', className)}
    >
      {children}
    </div>
  );
}
