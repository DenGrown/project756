import type { CSSProperties, ReactNode } from 'react';

/**
 * Per-sport card palette and illustration.
 *
 * The reference scanner uses a picture per sport. We keep the same idea but
 * draw the scenes locally as lightweight SVGs: no remote image dependency, no
 * CORS, no broken thumbnails when a CDN is unavailable.
 */
export interface SportTheme {
  from: string;
  to: string;
  accent: string;
}

export const SPORT_THEMES: Record<string, SportTheme> = {
  esports: { from: '#24134d', to: '#0d1736', accent: '#8b7bff' },
  cs2: { from: '#3b2a10', to: '#151516', accent: '#f3b34c' },
  'dota-2': { from: '#43151b', to: '#1a1015', accent: '#f05d68' },
  lol: { from: '#102c40', to: '#111827', accent: '#62b5f5' },
  valorant: { from: '#3b1b35', to: '#17121d', accent: '#ff6b94' },
  soccer: { from: '#123d31', to: '#081c2b', accent: '#4ade80' },
  basketball: { from: '#4a2410', to: '#1b1420', accent: '#fb923c' },
  'table-tennis': { from: '#3d2032', to: '#16141f', accent: '#f9a8d4' },
  tennis: { from: '#3b3a0d', to: '#1a2020', accent: '#d9f99d' },
  'ice-hockey': { from: '#0f3448', to: '#0b1524', accent: '#67e8f9' },
  baseball: { from: '#421720', to: '#1a1220', accent: '#fb7185' },
  volleyball: { from: '#22345c', to: '#10172a', accent: '#93c5fd' },
  'american-football': { from: '#3b2414', to: '#19151a', accent: '#f59e0b' },
  'mixed-martial-arts': { from: '#41151f', to: '#1a1018', accent: '#f87171' },
  handball: { from: '#403112', to: '#1a1720', accent: '#fbbf24' },
  cricket: { from: '#173d2c', to: '#101a20', accent: '#86efac' },
  rugby: { from: '#173b3b', to: '#111a20', accent: '#5eead4' },
  darts: { from: '#3d1734', to: '#1a101a', accent: '#f0abfc' },
  boxing: { from: '#46131a', to: '#1a1015', accent: '#fb7185' },
  snooker: { from: '#153a25', to: '#101a1a', accent: '#6ee7b7' },
  futsal: { from: '#1e3b24', to: '#101a1a', accent: '#86efac' },
  badminton: { from: '#3c3510', to: '#1a1810', accent: '#fde68a' },
  waterpolo: { from: '#143a52', to: '#0b1724', accent: '#7dd3fc' },
  default: { from: '#2a2c4a', to: '#111421', accent: '#a5b4fc' },
};

const LINE = 'rgba(255,255,255,.76)';
const SOFT = 'rgba(255,255,255,.13)';
const GLOW = 'rgba(255,255,255,.3)';

function soccer(): ReactNode {
  return (
    <>
      <rect x="22" y="20" width="196" height="80" rx="9" fill="rgba(255,255,255,.055)" stroke={SOFT} />
      <path d="M120 20v80M22 60h196" stroke={SOFT} />
      <circle cx="120" cy="60" r="31" stroke={GLOW} fill="none" />
      <circle cx="120" cy="60" r="10" fill="none" stroke={LINE} strokeWidth="3" />
      <path d="M120 50l9 7-4 11h-10l-4-11 9-7z" fill={LINE} opacity=".9" />
      <path d="M22 39h27a21 21 0 0 1 0 42H22M218 39h-27a21 21 0 0 0 0 42h27" fill="none" stroke={GLOW} />
      <circle cx="176" cy="43" r="5" fill="var(--sport-accent)" />
    </>
  );
}

function basketball(): ReactNode {
  return (
    <>
      <path d="M20 94c28-38 75-58 200-58" fill="none" stroke={SOFT} strokeWidth="2" />
      <path d="M20 94c28-38 75-58 200-58" fill="none" stroke={GLOW} />
      <path d="M42 22v76M198 22v76M42 60h156" stroke={SOFT} />
      <circle cx="158" cy="55" r="30" fill="rgba(255,255,255,.06)" stroke={LINE} strokeWidth="3" />
      <path d="M128 55h60M158 25c-10 12-10 48 0 60M158 25c10 12 10 48 0 60" fill="none" stroke={LINE} />
      <path d="M136 35c14 12 30 28 42 42M180 35c-14 12-30 28-42 42" fill="none" stroke={GLOW} opacity=".65" />
      <circle cx="199" cy="25" r="13" fill="none" stroke={SOFT} />
    </>
  );
}

function tennis(): ReactNode {
  return (
    <>
      <path d="M24 88V36h192v52" fill="none" stroke={SOFT} />
      <path d="M24 62h192" stroke={SOFT} />
      <path d="M120 88V66" stroke={SOFT} />
      <ellipse cx="165" cy="40" rx="24" ry="31" transform="rotate(38 165 40)" fill="rgba(255,255,255,.07)" stroke={LINE} strokeWidth="3" />
      <path d="M147 67l-20 19M154 60l-7 8" stroke={LINE} strokeWidth="3" />
      <path d="M183 21l-20 20M191 29l-20 20" stroke={GLOW} />
      <circle cx="65" cy="37" r="8" fill="var(--sport-accent)" />
    </>
  );
}

function tableTennis(): ReactNode {
  return (
    <>
      <path d="M20 68h200M20 82h200" stroke={SOFT} />
      <path d="M56 38v64M56 38h28v64" fill="none" stroke={GLOW} opacity=".55" />
      <ellipse cx="158" cy="45" rx="30" ry="25" transform="rotate(32 158 45)" fill="rgba(255,255,255,.08)" stroke={LINE} strokeWidth="3" />
      <path d="M137 60l-20 24" stroke={LINE} strokeWidth="5" />
      <path d="M146 34c12 1 22 8 28 19" fill="none" stroke={GLOW} />
      <circle cx="91" cy="43" r="9" fill="var(--sport-accent)" />
      <path d="M78 29c7-9 19-12 29-7" fill="none" stroke={GLOW} strokeDasharray="3 5" />
    </>
  );
}

function hockey(): ReactNode {
  return (
    <>
      <rect x="18" y="18" width="204" height="84" rx="28" fill="none" stroke={SOFT} />
      <path d="M18 60h204" stroke={SOFT} />
      <path d="M52 30v60M188 30v60" stroke={GLOW} opacity=".5" />
      <path d="M62 78l47-40 13 12-54 41-14-2 8-11z" fill="rgba(255,255,255,.08)" stroke={LINE} strokeWidth="3" />
      <path d="M75 86c22 4 57 4 84-5" fill="none" stroke={LINE} strokeWidth="4" />
      <ellipse cx="170" cy="72" rx="17" ry="7" fill="var(--sport-accent)" opacity=".8" />
      <circle cx="167" cy="34" r="5" fill={GLOW} />
    </>
  );
}

function baseball(): ReactNode {
  return (
    <>
      <path d="M25 96l80-73 84 73z" fill="rgba(255,255,255,.04)" stroke={SOFT} />
      <path d="M105 23v73M25 96l160-73" stroke={SOFT} />
      <circle cx="171" cy="45" r="18" fill="rgba(255,255,255,.09)" stroke={LINE} strokeWidth="3" />
      <path d="M158 33c11 6 16 17 26 24M184 33c-11 6-16 17-26 24" fill="none" stroke={GLOW} />
      <path d="M42 80l43-48 8 7-43 48z" fill="rgba(255,255,255,.1)" stroke={LINE} strokeWidth="2" />
    </>
  );
}

function volleyball(): ReactNode {
  return (
    <>
      <path d="M20 88V28h200v60" fill="none" stroke={SOFT} />
      <path d="M20 48h200M20 68h200M80 28v60M160 28v60" stroke={SOFT} />
      <circle cx="117" cy="48" r="25" fill="rgba(255,255,255,.08)" stroke={LINE} strokeWidth="3" />
      <path d="M94 42c18 4 31-3 46-12M97 63c15-12 31-13 44 1M113 23c-2 18 2 35 10 49" fill="none" stroke={GLOW} />
      <path d="M32 34l26 12M208 34l-26 12" stroke="var(--sport-accent)" />
    </>
  );
}

function americanFootball(): ReactNode {
  return (
    <>
      <path d="M20 92V28h200v64M40 28v64M200 28v64M20 48h200M20 72h200" stroke={SOFT} />
      <ellipse cx="145" cy="58" rx="36" ry="22" transform="rotate(-23 145 58)" fill="rgba(255,255,255,.1)" stroke={LINE} strokeWidth="3" />
      <path d="M118 75l54-35M133 63l8 6M143 56l8 6M153 49l8 6M163 42l8 6" stroke={GLOW} strokeWidth="2" />
      <path d="M52 20v42M42 28h20" stroke={LINE} />
      <circle cx="196" cy="92" r="4" fill="var(--sport-accent)" />
    </>
  );
}

function combat(): ReactNode {
  return (
    <>
      <path d="M18 38h204M18 55h204M18 72h204" stroke={SOFT} />
      <path d="M28 30v70M212 30v70" stroke={GLOW} opacity=".5" />
      <path d="M105 32c-18 2-27 17-24 35 2 15 14 25 30 25 10 0 18-5 23-13l15 2c10 2 18-4 20-13 2-8-3-16-12-18l-12-2c-2-11-11-19-22-19-6 0-12 1-18 3z" fill="rgba(255,255,255,.11)" stroke={LINE} strokeWidth="3" />
      <path d="M113 48c-5 8-4 18 3 24" fill="none" stroke={GLOW} />
      <path d="M164 45l7 14-15 2" fill="none" stroke={LINE} />
      <path d="M60 30l-10 8 14 2" fill="var(--sport-accent)" opacity=".8" />
    </>
  );
}

function cs2(): ReactNode {
  return (
    <>
      <rect x="28" y="26" width="184" height="68" rx="10" fill="rgba(243,179,76,.06)" stroke={SOFT} />
      <circle cx="150" cy="58" r="31" fill="none" stroke={LINE} strokeWidth="2" />
      <circle cx="150" cy="58" r="17" fill="none" stroke={GLOW} />
      <path d="M150 20v22M150 74v20M112 58h22M166 58h22" stroke={LINE} strokeWidth="3" />
      <circle cx="150" cy="58" r="4" fill="var(--sport-accent)" />
      <path d="M46 78l48-34 13 9-44 39-17-2 0-12z" fill="rgba(255,255,255,.08)" stroke={GLOW} strokeWidth="2" />
      <path d="M55 88h45M67 78l14 10" stroke={SOFT} />
      <path d="M202 30l8-8M208 34l8-8" stroke="var(--sport-accent)" />
    </>
  );
}

function dota2(): ReactNode {
  return (
    <>
      <path d="M120 20l66 23v30c0 25-28 41-66 47-38-6-66-22-66-47V43l66-23z" fill="rgba(240,93,104,.09)" stroke={LINE} strokeWidth="2" />
      <path d="M120 31l52 18v22c0 18-21 30-52 36-31-6-52-18-52-36V49l52-18z" fill="none" stroke={SOFT} />
      <path d="M120 42v48M96 58h48M102 78l36-30M138 78l-36-30" stroke="var(--sport-accent)" strokeWidth="2" opacity=".9" />
      <circle cx="120" cy="60" r="8" fill={GLOW} />
      <path d="M36 92l32-12M204 92l-32-12" stroke={SOFT} />
    </>
  );
}

function lol(): ReactNode {
  return (
    <>
      <path d="M48 76l16-40 24 18 32-28 32 28 24-18 16 40-28 12H76L48 76z" fill="rgba(98,181,245,.08)" stroke={LINE} strokeWidth="2" />
      <path d="M88 76l22-34 22 34-22 12-22-12z" fill="none" stroke="var(--sport-accent)" strokeWidth="2" />
      <circle cx="110" cy="38" r="4" fill={GLOW} />
      <circle cx="130" cy="38" r="4" fill={GLOW} />
      <path d="M72 88h96M92 96h56" stroke={SOFT} />
      <path d="M42 34l10 6M208 34l-10 6" stroke="var(--sport-accent)" />
    </>
  );
}

function valorant(): ReactNode {
  return (
    <>
      <path d="M55 25h38l27 36 27-36h38l-65 70-65-70z" fill="rgba(255,107,148,.09)" stroke={LINE} strokeWidth="2" />
      <path d="M79 38l41 43 41-43" fill="none" stroke="var(--sport-accent)" strokeWidth="3" />
      <path d="M120 38v48" stroke={SOFT} />
      <circle cx="120" cy="59" r="7" fill={GLOW} />
      <path d="M30 94h180M42 26l-10-8M198 26l10-8" stroke={SOFT} />
    </>
  );
}

function esports(): ReactNode {
  return (
    <>
      <rect x="42" y="22" width="156" height="70" rx="10" fill="rgba(255,255,255,.05)" stroke={SOFT} />
      <rect x="55" y="34" width="130" height="43" rx="4" fill="rgba(139,123,255,.18)" stroke={LINE} opacity=".8" />
      <path d="M96 57h48M120 34v46" stroke={GLOW} opacity=".6" />
      <path d="M65 92h110" stroke={LINE} />
      <path d="M92 92v-8h56v8M100 80h40" stroke={SOFT} />
      <path d="M174 35l12-12M30 80l20-18M204 83l-18-17" stroke="var(--sport-accent)" opacity=".8" />
      <circle cx="181" cy="24" r="3" fill={LINE} />
      <circle cx="38" cy="30" r="2" fill={GLOW} />
    </>
  );
}

function handball(): ReactNode {
  return (
    <>
      <path d="M45 28v64h150V28M45 38h150M45 82h150" fill="none" stroke={SOFT} />
      <path d="M45 28h150M45 92h150" stroke={GLOW} opacity=".5" />
      <circle cx="152" cy="48" r="19" fill="rgba(255,255,255,.09)" stroke={LINE} strokeWidth="3" />
      <path d="M138 35c9 8 17 17 26 26M166 34c-9 9-17 18-26 27" stroke={GLOW} />
      <path d="M73 26c15 7 26 14 37 20" fill="none" stroke={LINE} />
      <circle cx="70" cy="68" r="4" fill="var(--sport-accent)" />
    </>
  );
}

function cricket(): ReactNode {
  return (
    <>
      <path d="M36 92h168M48 32h68M73 32v54M91 32v54M109 32v54" stroke={SOFT} />
      <path d="M160 22l28 54-8 5-28-55z" fill="rgba(255,255,255,.11)" stroke={LINE} strokeWidth="3" />
      <path d="M151 70l22 11" stroke={LINE} strokeWidth="6" />
      <circle cx="147" cy="34" r="7" fill="var(--sport-accent)" />
      <path d="M34 26h120" stroke={GLOW} opacity=".5" />
    </>
  );
}

function rugby(): ReactNode {
  return (
    <>
      <path d="M34 28v64M60 28v64M34 60h26M194 28v64M218 28v64M194 60h24" stroke={SOFT} />
      <ellipse cx="128" cy="61" rx="39" ry="20" transform="rotate(25 128 61)" fill="rgba(255,255,255,.09)" stroke={LINE} strokeWidth="3" />
      <path d="M103 73l50-25M108 58l9 5M119 54l9 5M130 50l9 5M141 46l9 5" stroke={GLOW} />
      <path d="M34 28h26M194 28h24" stroke={LINE} />
    </>
  );
}

function darts(): ReactNode {
  return (
    <>
      <circle cx="150" cy="58" r="34" fill="rgba(255,255,255,.055)" stroke={SOFT} />
      <circle cx="150" cy="58" r="24" fill="none" stroke={LINE} opacity=".5" />
      <circle cx="150" cy="58" r="13" fill="none" stroke={GLOW} />
      <path d="M150 24v68M116 58h68" stroke={SOFT} />
      <path d="M108 18l28 33-5 5-30-28z" fill="rgba(255,255,255,.16)" stroke={LINE} />
      <path d="M101 15l9 1-2 8-6-2z" fill="var(--sport-accent)" />
      <path d="M175 25l12-8M187 17l-3 9 6 2z" fill={LINE} />
    </>
  );
}

function snooker(): ReactNode {
  return (
    <>
      <rect x="28" y="27" width="184" height="66" rx="10" fill="rgba(255,255,255,.05)" stroke={SOFT} />
      <path d="M28 42h184M28 78h184" stroke={SOFT} />
      <circle cx="98" cy="59" r="5" fill="var(--sport-accent)" />
      <circle cx="118" cy="54" r="5" fill={LINE} />
      <circle cx="137" cy="65" r="5" fill={GLOW} />
      <circle cx="160" cy="51" r="4" fill="var(--sport-accent)" opacity=".75" />
      <path d="M38 84l125-28" stroke={LINE} strokeWidth="3" />
      <path d="M38 84l-9 2" stroke={GLOW} />
    </>
  );
}

function badminton(): ReactNode {
  return (
    <>
      <ellipse cx="145" cy="43" rx="23" ry="30" transform="rotate(35 145 43)" fill="rgba(255,255,255,.07)" stroke={LINE} strokeWidth="3" />
      <path d="M127 67l-18 20M134 61l-7 9" stroke={LINE} strokeWidth="3" />
      <path d="M75 34l24 8-7 22-20-5z" fill="rgba(255,255,255,.12)" stroke={GLOW} />
      <path d="M81 40l14 4M78 49l14 4M75 58l14 4" stroke={LINE} />
      <circle cx="49" cy="76" r="5" fill="var(--sport-accent)" />
    </>
  );
}

function waterpolo(): ReactNode {
  return (
    <>
      <path d="M18 76c18-9 32-9 50 0s32 9 50 0 32-9 50 0 32 9 50 0M18 92c18-9 32-9 50 0s32 9 50 0 32-9 50 0 32 9 50 0" fill="none" stroke={SOFT} />
      <circle cx="165" cy="43" r="20" fill="rgba(255,255,255,.09)" stroke={LINE} strokeWidth="3" />
      <path d="M149 31c9 8 17 15 28 23M180 31c-9 8-17 15-28 23" stroke={GLOW} />
      <path d="M50 56l20-12 16 11-9 17-18-3z" fill="rgba(255,255,255,.08)" stroke={SOFT} />
      <path d="M65 68l-8 16" stroke={LINE} />
    </>
  );
}

function fallback(): ReactNode {
  return (
    <>
      <path d="M84 30h72v18H84zM104 48h32v14h-32z" fill="rgba(255,255,255,.08)" stroke={SOFT} />
      <path d="M120 62v18M98 84h44M104 92h32" stroke={LINE} strokeWidth="4" />
      <circle cx="170" cy="38" r="22" fill="none" stroke={GLOW} />
      <path d="M154 26l32 24M186 26l-32 24" stroke={SOFT} />
      <circle cx="65" cy="45" r="4" fill="var(--sport-accent)" />
    </>
  );
}

export function SportArt({ sport }: { sport: string }) {
  const art = (() => {
    switch (sport) {
      case 'soccer': return soccer();
      case 'basketball': return basketball();
      case 'table-tennis': return tableTennis();
      case 'tennis': return tennis();
      case 'ice-hockey': return hockey();
      case 'baseball': return baseball();
      case 'volleyball': return volleyball();
      case 'american-football': return americanFootball();
      case 'mixed-martial-arts':
      case 'boxing': return combat();
      case 'esports': return esports();
      case 'cs2': return cs2();
      case 'dota-2': return dota2();
      case 'lol': return lol();
      case 'valorant': return valorant();
      case 'handball': return handball();
      case 'cricket': return cricket();
      case 'rugby': return rugby();
      case 'darts': return darts();
      case 'snooker': return snooker();
      case 'badminton': return badminton();
      case 'waterpolo': return waterpolo();
      case 'futsal': return soccer();
      default: return fallback();
    }
  })();
  return (
    <svg
      className="sport-art"
      viewBox="0 0 240 120"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="xMidYMid slice"
    >
      {art}
    </svg>
  );
}

export function sportCardStyle(sport: string): CSSProperties {
  const theme = SPORT_THEMES[sport] ?? SPORT_THEMES.default!;
  return {
    '--sport-from': theme.from,
    '--sport-to': theme.to,
    '--sport-accent': theme.accent,
  } as CSSProperties;
}

