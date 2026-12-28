import type { ThemeKey } from 'claude-code';
import { inks, small, whole } from './sprites';

// The animals of Herdr Link, two pixels to a cell: a sheep for Codex, an owl for
// Gemini, a dog for Claude's own agents. Their inks are fixed, like the drawings.
// What says something in words or marks keeps the theme's colours.
export type Ink = ThemeKey | `#${string}`;
export type Kind = keyof typeof small;
// `a` walks. `look` sits and faces you, `rest` lies.
export type Stance = { pose: 'look' | 'a' | 'rest'; mark?: { text: string; color: ThemeKey } };
export type Pixels = { text: string; color?: Ink; background?: Ink };

export function drawing(rows: readonly string[], isLight: boolean): Pixels[][] {
  const ink = inks[isLight ? 'light' : 'dark'];
  return Array.from({ length: Math.ceil(rows.length / 2) }, (_, y) => {
    const spans: Pixels[] = [];
    [...rows[y * 2]!].forEach((char, x) => {
      const top = ink[char] as Ink | undefined, bottom = ink[rows[y * 2 + 1]?.[x] ?? '.'] as Ink | undefined;
      const text = top ? '▀' : bottom ? '▄' : ' ', color = top ?? bottom, background = top && bottom;
      const last = spans.at(-1);
      if (last && last.text[0] === text && last.color === color && last.background === background) last.text += text;
      else spans.push({ text, color, background });
    });
    return spans;
  });
}
export const wholeAnimal = (kind: Kind, { pose }: Stance, isLight: boolean) => drawing(whole[kind][pose === 'a' ? 'b' : pose], isLight);
export const smallAnimal = (kind: Kind, pose: Stance['pose'] | 'b', isLight: boolean) => drawing(small[kind][pose], isLight);
