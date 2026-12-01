import React, { useId } from 'react';

export function NovaRing({ state = 'idle', size = 'compact', reducedMotion = false }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const ringGrad = `nova-ring-g-${uid}`;
  const coreGrad = `nova-core-g-${uid}`;
  return (
    <div
      className={`nova-ring${size === 'hero' ? ' is-hero' : ''}`}
      data-state={state}
      data-size={size}
      data-reduced-motion={reducedMotion || undefined}
      aria-hidden="true"
    >
      <span className="ring-light" />
      <svg viewBox="0 0 64 64" fill="none">
        <defs>
          <linearGradient id={ringGrad} x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#2563EB" />
          </linearGradient>
          <radialGradient id={coreGrad} cx="36%" cy="32%" r="68%">
            <stop offset="0%" stopColor="#E0F2FE" />
            <stop offset="36%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#1D4ED8" />
          </radialGradient>
        </defs>
        <circle className="ring-track" cx="32" cy="32" r="28" stroke={`url(#${ringGrad})`} strokeWidth="1.25" />
        <circle className="ring-orbit" cx="32" cy="32" r="21.5" stroke={`url(#${ringGrad})`} strokeWidth="1.4" strokeDasharray="5 5" strokeLinecap="round" />
        <circle className="ring-arc" cx="32" cy="32" r="28" stroke={`url(#${ringGrad})`} strokeWidth="2.1" strokeDasharray="28 148" strokeLinecap="round" />
        <circle className="ring-core" cx="32" cy="32" r="11" fill={`url(#${coreGrad})`} />
        <circle cx="32" cy="32" r="11" stroke="#FFFFFF" strokeOpacity="0.58" strokeWidth="0.9" />
      </svg>
    </div>
  );
}
