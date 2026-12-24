import { Character, TimelineClip } from '../types';

/**
 * Klick auf eine Figur: sie wird DIE Sprecherin der Zeile. Mit Strg/Umschalt kommt sie dazu.
 * Früher wurde immer nur angehängt — die Szene exportierte aber die erste Figur, automatisch
 * erkannte Zeilen blieben also bei der ersten Rolle, obwohl man eine andere angeklickt hatte.
 */
export function toggleSpeaker(current: string[], name: string, addToOthers = false): string[] {
  if (current.includes(name)) return current.filter((n) => n !== name);
  return addToOthers ? [...current, name] : [name];
}

/** Zeile ohne eigenes Bild: sie zeigt das ihrer Figur. Ein altes Zeilenbild gewann sonst — im Pack ist das Bild der längsten Zeile das Gesicht der Figur. */
export const NO_LINE_PICTURE = { imageUrl: undefined, originalImageFilename: undefined, capturedAtTime: undefined };

/** Vom Editor selbst vergebener Bildname (figur.png, figur_avatar.png, figur_frame_3.png)? Dazu gibt es keine Datei des Nutzers. */
export function isAutoImageName(filename: string, clip: TimelineClip, characters: Character[]): boolean {
  const base = (filename.split(/[/\\]/).pop() || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase();
  // „_frame_1“: Standbild einer Figur ohne lateinische Buchstaben · in fremden Packs heißt das Figurenbild wie eine Zeile („001_Goku.png“)
  if (base === 'default' || base.endsWith('_avatar') || /^_frame_\d+$/.test(base) || characters.some((c) => c.avatarFilename === filename)) return true;
  const names = [...(clip.dubCharacters || []), ...characters.map((c) => c.name)];
  return names.some((n) => {
    const raw = n.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    return [raw, raw.replace(/^_+|_+$/g, '')].some((k) => !!k && (base === k || (base.startsWith(k + '_frame_') && /^\d+$/.test(base.slice(k.length + 7)))));
  });
}
