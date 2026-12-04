/**
 * Canonical pastel avatar palettes for members.
 * Ensures the color selected in Settings ALWAYS matches the user's rendered avatar everywhere.
 */

export interface AvatarPalette {
  name: string;
  color: string;
  bg: string;
  text: string;
  border: string;
}

export const AVATAR_PALETTES: AvatarPalette[] = [
  { name: 'Lavender', color: '#8B7CF6', bg: '#F0ECFF', text: '#6D28D9', border: '#DDD6FE' },
  { name: 'Sage', color: '#10B981', bg: '#ECFDF5', text: '#047857', border: '#A7F3D0' },
  { name: 'Rose', color: '#F43F5E', bg: '#FFF1F2', text: '#BE123C', border: '#FECDD3' },
  { name: 'Butter', color: '#F59E0B', bg: '#FEF3C7', text: '#B45309', border: '#FDE68A' },
  { name: 'Sky', color: '#0EA5E9', bg: '#F0F9FF', text: '#0369A1', border: '#BAE6FD' },
  { name: 'Peach', color: '#F97316', bg: '#FFF7ED', text: '#C2410C', border: '#FFEDD5' },
  { name: 'Orchid', color: '#A855F7', bg: '#FAF5FF', text: '#7E22CE', border: '#E9D5FF' },
  { name: 'Mint', color: '#14B8A6', bg: '#F0FDFA', text: '#0F766E', border: '#99F6E4' }
];

// Legacy default hex aliases mapped to their nearest canonical swatch
const LEGACY_COLOR_MAP: Record<string, string> = {
  '#ec4899': '#F43F5E', // Pink -> Rose
  '#3b82f6': '#0EA5E9', // Blue -> Sky
  '#0284c7': '#0EA5E9', // Sky-600 -> Sky
  '#6366f1': '#8B7CF6'  // Indigo -> Lavender
};

export function getMemberAvatarPalette(colorOrSeed: string = ''): AvatarPalette {
  const trimmed = (colorOrSeed || '').trim();
  if (!trimmed) return AVATAR_PALETTES[0];

  const lower = trimmed.toLowerCase();

  // 1. Direct match by hex color or palette name
  const directMatch = AVATAR_PALETTES.find(
    (p) => p.color.toLowerCase() === lower || p.name.toLowerCase() === lower
  );
  if (directMatch) return directMatch;

  // 2. Legacy hex color alias match
  const aliasedHex = LEGACY_COLOR_MAP[lower];
  if (aliasedHex) {
    const aliasMatch = AVATAR_PALETTES.find(
      (p) => p.color.toLowerCase() === aliasedHex.toLowerCase()
    );
    if (aliasMatch) return aliasMatch;
  }

  // 3. Deterministic hash fallback for non-color seeds (user ID or display name)
  let hash = 0;
  for (let i = 0; i < trimmed.length; i++) {
    hash = (hash << 5) - hash + trimmed.charCodeAt(i);
    hash |= 0;
  }
  const index = Math.abs(hash) % AVATAR_PALETTES.length;
  return AVATAR_PALETTES[index];
}

/**
 * Resolves any member avatar_color or seed into its canonical hex color from AVATAR_PALETTES.
 */
export function resolveAvatarColor(colorOrSeed: string = ''): string {
  return getMemberAvatarPalette(colorOrSeed).color;
}
