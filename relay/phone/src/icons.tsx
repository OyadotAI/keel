// The phone page's icons: a few SF Symbols-like glyphs drawn inline, so they take the text colour,
// scale with it and cost no request. Text glyphs (‹ › ✕ ■ ↑) render in whatever font the phone
// picks and never line up; these do. Decorative by default: the control carries the label.

const PATHS = {
  back: "M15 5l-7 7 7 7",
  forward: "M9 5l7 7-7 7",
  up: "M12 19V6M6 11.5L12 5.5l6 6",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.5 4.5L19 7",
  alert: "M12 6.5v7.5M12 18v.01",
  scan: "M4 9V6a2 2 0 012-2h3M15 4h3a2 2 0 012 2v3M20 15v3a2 2 0 01-2 2h-3M9 20H6a2 2 0 01-2-2v-3M8 12h8",
  link: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1",
  bell: "M6 16V11a6 6 0 0112 0v5l1.5 2h-15zM10 20.5a2 2 0 004 0",
  terminal: "M5 7l5 5-5 5M12 17h7",
  laptop: "M5 6h14v9H5zM3 18h18",
  pause: "M8 12h8",
  sparkle: "M12 4v4M12 16v4M4 12h4M16 12h4M7 7l2 2M15 15l2 2M17 7l-2 2M9 15l-2 2",
} as const;

export type IconName = keyof typeof PATHS | "stop";

/** One icon at `size` px, stroked in the current colour. */
export function Icon({ name, size = 20, class: cls = "" }: { name: IconName; size?: number; class?: string }) {
  return (
    <svg class={`icon ${cls}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {name === "stop" ? (
        <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
      ) : (
        <path d={PATHS[name]} fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
      )}
    </svg>
  );
}

const PETALS = Array.from({ length: 8 }, (_, i) => i);

/** The iOS activity indicator: eight petals stepping round, rather than a spinning ring. */
export function Spinner({ size = 20 }: { size?: number }) {
  return (
    <svg class="spinner" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {PETALS.map((i) => (
        <line key={i} x1="12" y1="3" x2="12" y2="7.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" opacity={0.25 + (i / PETALS.length) * 0.75} transform={`rotate(${i * 45} 12 12)`} />
      ))}
    </svg>
  );
}

/** The welcome screens' mark: the app's tile, with the computer it pairs with drawn on it. */
export function AppTile() {
  return <span class="app-tile" role="img" aria-label="Oya Factory"><Icon name="laptop" size={44} /></span>;
}
