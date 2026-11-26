/** Small presentation helpers shared across screens. */

import type { BilingualText } from '../../shared/lesson.js';
import type { Language } from '../../shared/constants.js';

/** Picks the text to show for a single-language view, falling back sensibly. */
export function pickText(text: BilingualText, language: Language): string {
  if (language === 'te') return text.te || text.en;
  if (language === 'en') return text.en || text.te;
  return text.en || text.te;
}

/** True when a bilingual value has content in both languages worth pairing. */
export function hasBothLanguages(text: BilingualText): boolean {
  return Boolean(text.en.trim()) && Boolean(text.te.trim());
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeDay(date: string, today: string): string {
  if (date === today) return 'Today';
  const delta = Math.round(
    (Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000,
  );
  if (delta === 1) return 'Tomorrow';
  if (delta === -1) return 'Yesterday';
  if (delta > 1 && delta < 7) return `In ${delta} days`;
  if (delta < -1 && delta > -7) return `${Math.abs(delta)} days ago`;
  return date;
}

/** Initials for an avatar placeholder; never shows more than two characters. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]!}${parts[parts.length - 1]![0]!}`.toUpperCase();
}
