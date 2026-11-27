// PROTOTYPE (#102): flips the dark theme between three palette directions. Throwaway; dev builds only.
import { useEffect, useState } from 'react';

const PALETTES = [
  ['A', 'Indigo + cyan'],
  ['B', 'Plum + pink'],
  ['C', 'Teal + lime'],
  ['D', 'Oxblood + orange'],
  ['E', 'Burgundy + gold'],
  ['F', 'Espresso + yellow'],
  ['G', 'Graphite + red'],
  ['H', 'Graphite + orange'],
  ['I', 'D+F: orange links, yellow headings'],
  ['J', 'I + glow + tinted cards'],
  ['K', 'Espresso: yellow links, orange headings + glow'],
] as const;

function initial(): number {
  const key = new URLSearchParams(window.location.search).get('palette') ?? sessionStorage.getItem('palette') ?? 'A';
  return Math.max(
    0,
    PALETTES.findIndex(([k]) => k === key),
  );
}

export function PaletteSwitcher() {
  const [index, setIndex] = useState(initial);
  const [key, name] = PALETTES[index]!;

  useEffect(() => {
    document.documentElement.dataset.palette = key;
    // Kept across in-app navigation, which drops unknown search params.
    sessionStorage.setItem('palette', key);
    const url = new URL(window.location.href);
    url.searchParams.set('palette', key);
    window.history.replaceState(window.history.state, '', url);
  }, [key]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select, [contenteditable]')) return;
      if (event.key === 'ArrowLeft') setIndex((i) => (i + PALETTES.length - 1) % PALETTES.length);
      if (event.key === 'ArrowRight') setIndex((i) => (i + 1) % PALETTES.length);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const step = (by: number) => setIndex((i) => (i + PALETTES.length + by) % PALETTES.length);
  const arrow = 'px-2 py-1 hover:opacity-70';
  return (
    <div
      style={{ background: '#fff', color: '#000', boxShadow: '0 4px 16px rgb(0 0 0 / 40%)' }}
      className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1 rounded-full px-2 py-1 font-mono text-xs"
    >
      <button type="button" className={arrow} onClick={() => step(-1)} aria-label="Previous palette">
        ←
      </button>
      <span className="min-w-36 text-center">
        {key} ({name})
      </span>
      <button type="button" className={arrow} onClick={() => step(1)} aria-label="Next palette">
        →
      </button>
    </div>
  );
}
