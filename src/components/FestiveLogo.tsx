'use client';

import { useEffect, useRef } from 'react';
import { isSnowSeason } from '@/lib/festiveSeason';

// Wraps the AbaPay logo and puts a Christmas cap on it during the festive window in
// src/lib/festiveSeason.ts (the same window as the snow), then takes it off again on its own.
// The cap is decided after mount from the visitor's clock, so the server render never differs;
// outside the window it stays hidden. Decorative only: aria-hidden, and it ignores clicks.
export default function FestiveLogo({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  const capRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    if (isSnowSeason() && capRef.current) capRef.current.style.display = 'block';
  }, []);

  return (
    <span className={`relative inline-flex shrink-0 ${className}`}>
      {children}
      <svg
        ref={capRef}
        aria-hidden="true"
        viewBox="0 0 64 52"
        style={{ display: 'none' }}
        className="pointer-events-none absolute -left-[18%] -top-[40%] w-[72%] max-w-[44px] -rotate-[18deg] drop-shadow-sm"
      >
        {/* cap */}
        <path d="M8 40 C 14 22, 30 6, 50 10 C 56 12, 58 20, 54 26 C 46 22, 40 30, 40 40 Z" fill="#DC2626" />
        <path d="M40 40 C 40 30, 46 22, 54 26 C 50 30, 46 34, 44 40 Z" fill="#B91C1C" />
        {/* fur brim */}
        <rect x="4" y="37" width="44" height="11" rx="5.5" fill="#FFFFFF" stroke="#E2E8F0" strokeWidth="1" />
        {/* pom-pom */}
        <circle cx="55" cy="27" r="6" fill="#FFFFFF" stroke="#E2E8F0" strokeWidth="1" />
      </svg>
    </span>
  );
}
