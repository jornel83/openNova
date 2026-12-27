import React from 'react';
import { Icon } from './icons.jsx';

export function BoardIcon({ name, size = 16 }) {
  return <Icon name={name} width={size} height={size} />;
}

const colors = ['#2865ef', '#8854db', '#eb7346', '#0b9488', '#c84c91', '#537092'];
const antennas = [
  <><path d="M20 13V7" /><circle cx="20" cy="6" r="2" /></>,
  <><path d="M16 13 11 7m13 6 5-6" /><circle cx="11" cy="7" r="1.5" /><circle cx="29" cy="7" r="1.5" /></>,
  <path d="M20 13Q12 12 14 5q6 1 6 8Q20 5 28 6q-1 6-8 7" />,
  <><path d="M14 13V8h12v5" fill="none" /><path d="M16 8h8" strokeWidth="4" /></>,
];

export function BoardAvatar({ member }) {
  // Keep the same avatar in the directory, sorted columns and editor.
  const index = member.avatarIndex;
  return (
    <svg viewBox="0 0 40 40" className="plan-avatar" aria-hidden="true" style={{ color: colors[index % colors.length] }}>
      <circle cx="20" cy="20" r="20" fill="currentColor" opacity=".18" />
      <g fill="currentColor" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">{antennas[index % antennas.length]}</g>
      <rect x="4" y="19" width="32" height="8" rx="4" fill="currentColor" opacity=".6" />
      <rect x="7" y="11" width="26" height="22" rx="10" fill="currentColor" />
      <rect x="9.5" y="15" width="21" height="14" rx="7" fill="white" />
      <path d="M16 20.5v3m8-3v3" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
