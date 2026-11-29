import React from 'react';
const paths={mic:'M9 4a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V4M5 10v1a7 7 0 0 0 14 0v-1M12 18v4m-4 0h8',send:'M12 19V5m-6 6 6-6 6 6',stop:'M7 7h10v10H7z',link:'M10 13a5 5 0 0 0 7 .1l3-3a5 5 0 0 0-7-7l-2 2m3 6a5 5 0 0 0-7-.1l-3 3a5 5 0 0 0 7 7l2-2',file:'M14 3H6v18h12V7l-4-4v4h4M9 12h6m-6 4h6',close:'m6 6 12 12M6 18 18 6',micOff:'m3 3 18 18M9 5V4a3 3 0 0 1 6 0v7m-6-2v2a3 3 0 0 0 4.5 2.6M5 10v1a7 7 0 0 0 12 5m2-6v1a7 7 0 0 1-.2 1.7M12 18v4m-4 0h8',work:'M4 7h16v13H4zM9 7V4h6v3m-11 6h16',chevron:'m9 5 7 7-7 7',open:'M14 3h7v7m0-7-10 10M10 5H4v15h15v-6'};
Object.assign(paths,{
  home:'m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1z',
  staff:'M15 21v-2a5 5 0 0 0-5-5H8a5 5 0 0 0-5 5v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m3-3a4 4 0 0 1 0 8m2 3a5 5 0 0 1 3 5',
  tasks:'m3 6 1.5 1.5L7 4m3 2h11M3 13l1.5 1.5L7 11m3 2h11M3 20l1.5 1.5L7 18m3 2h11',
  panel:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm5 0v16',
  folder:'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
  compose:'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M15 4l5 5m-1-7 3 3-12 12-5 1 1-5z',
  plus:'M12 5v14M5 12h14',search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
  film:'M3 6h18v14H3zM3 10h18M6 6l3 4m3-4 3 4m2-4 3 4',social:'M4 4h16v16H4zM8 8h8m-8 4h8m-8 4h5',
});
export function Icon({name,...props}){return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={paths[name]||paths.work}/></svg>;}
