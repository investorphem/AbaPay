'use client';

import { useEffect, useRef } from 'react';
import { isSnowSeason } from '@/lib/festiveSeason';

// Festive snow over the consumer app and the NIM mini app, only inside the yearly window in
// src/lib/festiveSeason.ts. Purely decorative: it ignores clicks and taps, sits below the
// modals, stops while the tab is hidden, and never runs for people who ask for reduced motion.
export default function Snowfall() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Decided after mount, from the visitor's own clock, so the server render never differs. Outside
  // the window (or with reduced motion) the canvas stays hidden and nothing is drawn.
  useEffect(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!isSnowSeason() || reduced) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    canvas.style.display = 'block';

    let width = 0;
    let height = 0;
    let frame = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    type Flake = { x: number; y: number; r: number; speed: number; drift: number; phase: number };
    let flakes: Flake[] = [];

    const make = (anywhere: boolean): Flake => ({
      x: Math.random() * width,
      y: anywhere ? Math.random() * height : -10,
      r: 1 + Math.random() * 2.5,
      speed: 0.3 + Math.random() * 0.9,
      drift: 0.3 + Math.random() * 0.7,
      phase: Math.random() * Math.PI * 2,
    });

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // About one flake per 12,000 px², capped so phones stay light.
      const count = Math.min(90, Math.round((width * height) / 12000));
      flakes = Array.from({ length: count }, () => make(true));
    };

    const draw = () => {
      ctx.clearRect(0, 0, width, height);
      // White snow is invisible on the light theme's near-white background, so in light mode the
      // flakes are a soft icy blue. Checked every frame, so switching theme recolours them at once.
      const dark = document.documentElement.classList.contains('dark');
      ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.9)' : 'rgba(96, 165, 250, 0.75)';
      ctx.strokeStyle = dark ? 'rgba(100, 116, 139, 0.35)' : 'rgba(37, 99, 235, 0.45)';
      ctx.lineWidth = dark ? 0.6 : 0.8;
      for (const f of flakes) {
        f.y += f.speed;
        f.phase += 0.01;
        f.x += Math.sin(f.phase) * f.drift * 0.5;
        if (f.y > height + 10) Object.assign(f, make(false));
        if (f.x > width + 10) f.x = -10;
        if (f.x < -10) f.x = width + 10;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      frame = requestAnimationFrame(draw);
    };

    const onVisibility = () => {
      cancelAnimationFrame(frame);
      if (!document.hidden) frame = requestAnimationFrame(draw);
    };

    resize();
    frame = requestAnimationFrame(draw);
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden="true" style={{ display: 'none' }} className="pointer-events-none fixed inset-0 z-40 h-full w-full" />;
}
