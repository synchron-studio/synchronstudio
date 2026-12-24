import { Character, PackInfo, TimelineClip } from '../types';
import localforage from 'localforage';

export interface SavedProject {
  id: string;
  title: string;
  updatedAt: number;
  packInfo: PackInfo;
  characters: Character[];
  clips: TimelineClip[];
  duration?: number;
  videoMediaName?: string;
  videoMediaUrl?: string;
  backingTrackName?: string;
  backingTrackUrl?: string;
  vocalsName?: string;
}

export const STORAGE_KEY_CURRENT = 'cvmodmaker_current_project';
const STORAGE_KEY_PROJECTS = 'cvmodmaker_saved_projects';

// Initialize a specific localforage instance for media files to keep them separate from other DBs
export const mediaStorage = localforage.createInstance({
  name: 'cvmodmaker_media_storage',
  driver: localforage.INDEXEDDB   // ohne IndexedDB lieber eine Meldung: der Ersatz (localStorage) fasst keine Videos und gehört auch dem Spiel
});

export type MediaKind = 'video' | 'backingTrack' | 'vocals';

export async function saveMediaFileToStorage(projectId: string, type: MediaKind, file: File | Blob): Promise<boolean> {
  try {
    await mediaStorage.setItem(`${projectId}_${type}`, file);
    return true;
  } catch (err) {
    console.error(`Failed to save ${type} to IndexedDB:`, err);
    return false;
  }
}

export async function loadMediaFileFromStorage(projectId: string, type: MediaKind): Promise<File | Blob | null> {
  try {
    const file = await mediaStorage.getItem<File | Blob>(`${projectId}_${type}`);
    return file || null;
  } catch (err) {
    console.error(`Failed to load ${type} from IndexedDB:`, err);
    return null;
  }
}

/** Eine einzelne Spur löschen (Papierkorb im Editor) — sonst war sie beim nächsten Öffnen wieder da. */
export async function removeMediaFileFromStorage(projectId: string, type: MediaKind) {
  try {
    await mediaStorage.removeItem(`${projectId}_${type}`);
  } catch (err) {
    console.error(`Failed to remove ${type} from IndexedDB:`, err);
  }
}

export async function deleteMediaFilesFromStorage(projectId: string) {
  try {
    await mediaStorage.removeItem(`${projectId}_video`);
    await mediaStorage.removeItem(`${projectId}_backingTrack`);
    await mediaStorage.removeItem(`${projectId}_vocals`);
    await mediaStorage.removeItem(`${projectId}_extras`);
  } catch (err) {
    console.error(`Failed to delete media for ${projectId} from IndexedDB:`, err);
  }
}

/** Bilder und Zeilen-Ton: als blob:-Adresse bzw. Blob überleben sie das Neuladen nicht, als
 *  data:-URL sprengen sie den localStorage. Deshalb liegen sie wie die Videos in IndexedDB. */
export interface ProjectExtras {
  avatars: Record<string, Blob>;
  clipAudio: Record<string, Blob>;
  clipImages: Record<string, Blob>;
  icon?: Blob;
  filler?: Blob;
}
const isPicture = (url?: string) => /^(blob:|data:image\/(?!svg))/.test(url || '');   // SVG = nur der Platzhalter
const blobOf = async (url?: string): Promise<Blob | undefined> => {
  if (!url || !isPicture(url)) return undefined;
  try { return await (await fetch(url)).blob(); } catch { return undefined; }
};
let extrasSeen: unknown[] = [];
let stored = { id: '', urls: new Set<string>() };   // Figurenbilder, die sicher in IndexedDB liegen; alle anderen bleiben im localStorage
let picturesInLocal = false;   // im localStorage stehen noch Bilder, die inzwischen in IndexedDB liegen könnten
let picturesLeftOut = false;   // localStorage voll: dort fehlen Bilder, die noch nicht in IndexedDB liegen
let extrasQueue: Promise<unknown> = Promise.resolve();   // nacheinander: ein älterer, langsamer Lauf darf den neueren nicht überholen
/** true = die Bilder liegen jetzt sicher in IndexedDB, das Projekt kann ohne sie noch einmal (kleiner) gespeichert werden */
export function saveProjectExtras(...args: Parameters<typeof writeProjectExtras>): Promise<boolean> {
  const run = extrasQueue.then(() => writeProjectExtras(...args));
  extrasQueue = run.catch(() => {});
  return run;
}
async function writeProjectExtras(projectId: string, packInfo: PackInfo, characters: Character[], clips: TimelineClip[]): Promise<boolean> {
  // Nur schreiben, wenn sich an Bildern/Ton etwas geändert hat (nicht bei jedem Verschieben)
  const seen = [projectId, packInfo.iconUrl, packInfo.fillerImageUrl, ...characters.flatMap((c) => [c.id, c.avatarUrl]), ...clips.flatMap((c) => (c.audioBlob || c.imageUrl?.startsWith('blob:') ? [c.id, c.audioBlob, c.imageUrl] : []))];
  if (seen.length === extrasSeen.length && seen.every((v, i) => v === extrasSeen[i])) return picturesInLocal;
  const extras: ProjectExtras = { avatars: {}, clipAudio: {}, clipImages: {}, icon: await blobOf(packInfo.iconUrl), filler: await blobOf(packInfo.fillerImageUrl) };
  for (const c of characters) { const b = await blobOf(c.avatarUrl); if (b) extras.avatars[c.id] = b; }
  for (const c of clips) {
    if (c.audioBlob instanceof Blob) extras.clipAudio[c.id] = c.audioBlob;
    if (c.imageUrl?.startsWith('blob:')) { const b = await blobOf(c.imageUrl); if (b) extras.clipImages[c.id] = b; }
  }
  const empty = !extras.icon && !extras.filler && ![extras.avatars, extras.clipAudio, extras.clipImages].some((o) => Object.keys(o).length);
  try {
    await (empty ? mediaStorage.removeItem(`${projectId}_extras`) : mediaStorage.setItem(`${projectId}_extras`, extras));
    extrasSeen = seen;
    stored = { id: projectId, urls: new Set(characters.filter((c) => extras.avatars[c.id]).map((c) => c.avatarUrl)) };
    return picturesInLocal;
  } catch (err) {
    console.error('Failed to save pictures/line audio to IndexedDB:', err);
    if (picturesLeftOut) window.dispatchEvent(new CustomEvent('ss-autosave', { detail: { ok: false } }));   // weder hier noch dort gespeichert
    return false;
  }
}
/** Projekte aus älteren Fassungen: Figurenbilder beim Start nebenbei aus dem localStorage nach IndexedDB umziehen.
 *  Die 5 MB dort teilt sich der Editor mit dem Spiel — waren sie voll, konnte auch das Spiel nichts mehr speichern. */
export function moveOldPictures(): void {
  extrasQueue = extrasQueue.then(async () => {
    for (const { id } of getSavedProjectsList()) {
      const old = (getSavedProjectsList().find((p) => p.id === id)?.characters || []).filter((c) => isPicture(c.avatarUrl));
      if (!old.length) continue;
      const x = (await mediaStorage.getItem<ProjectExtras>(`${id}_extras`)) || { avatars: {}, clipAudio: {}, clipImages: {} };
      for (const c of old) { const b = await blobOf(c.avatarUrl); if (b) x.avatars[c.id] = b; }
      await mediaStorage.setItem(`${id}_extras`, x);
      // Erst jetzt, wo sie sicher liegen, aus dem localStorage nehmen (frisch gelesen: inzwischen kann gespeichert worden sein)
      const moved = new Set(old.filter((c) => x.avatars[c.id]).map((c) => c.avatarUrl));
      const slim = (p: SavedProject) => (p.id !== id ? p : { ...p, characters: p.characters.map((c) => (moved.has(c.avatarUrl) ? { ...c, avatarUrl: undefined as unknown as string } : c)) });
      const list = getSavedProjectsList();
      if (!list.some((p) => p.id === id)) { await mediaStorage.removeItem(`${id}_extras`); continue; }   // gerade gelöscht
      trySetItem(STORAGE_KEY_PROJECTS, JSON.stringify(list.map(slim)));
      const current = getActiveProjectFromStorage();
      if (current?.id === id) trySetItem(STORAGE_KEY_CURRENT, JSON.stringify(slim(current)));
    }
  }).catch(() => { /* IndexedDB gesperrt: alles bleibt, wie es war */ });
}
export async function withProjectExtras(project: SavedProject): Promise<SavedProject> {
  let x: ProjectExtras | null = null;
  try { x = await mediaStorage.getItem<ProjectExtras>(`${project.id}_extras`); } catch { /* egal */ }
  if (!x) return project;
  const url = (b?: Blob) => (b ? URL.createObjectURL(b) : undefined);
  return {
    ...project,
    packInfo: { ...project.packInfo, iconUrl: project.packInfo.iconUrl || url(x.icon), iconBlob: x.icon, fillerImageUrl: project.packInfo.fillerImageUrl || url(x.filler), fillerImageBlob: x.filler },
    characters: (project.characters || []).map((c) => (c.avatarUrl ? c : { ...c, avatarUrl: url(x!.avatars[c.id]) as string })),
    clips: (project.clips || []).map((c) => ({ ...c, audioBlob: c.audioBlob || x!.clipAudio[c.id], imageUrl: c.imageUrl || url(x!.clipImages[c.id]) })),
  };
}

/** Große data:-URLs (Bilder) kosten viel vom ~5-MB-Speicher des Browsers. */
const BIG_DATA_URL = 150_000;

function trySetItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function saveActiveProjectLocally(
  projectId: string,
  packInfo: PackInfo,
  characters: Character[],
  clips: TimelineClip[],
  videoMediaName?: string,
  backingTrackName?: string,
  videoMediaUrl?: string,
  backingTrackUrl?: string,
  duration?: number,
  vocalsName?: string
): SavedProject {
  // Clean temporary blob object URLs while keeping persistent data/http URLs
  const sanitizeUrl = (url?: string, defaultFallback?: string) => {
    if (!url) return defaultFallback;
    if (url.startsWith('blob:')) return defaultFallback;
    return url;
  };

  const cleanPackInfo: PackInfo = {
    ...packInfo,
    iconBlob: undefined,
    fillerImageBlob: undefined,
    iconUrl: sanitizeUrl(packInfo.iconUrl),
    fillerImageUrl: sanitizeUrl(packInfo.fillerImageUrl),
  };

  // Dateien (File/Blob) lassen sich nicht als JSON speichern — sie wurden zu einem leeren
  // Objekt {}, und nach dem Neuladen brach der Export an genau diesem "Bild" ab.
  // Hochgeladene Bilder liegen in IndexedDB (saveProjectExtras) — hier nur, was dort noch nicht sicher angekommen ist
  const cleanCharacters = characters.map((c) => ({
    ...c,
    avatarFile: undefined,
    avatarUrl: (stored.id === projectId && stored.urls.has(c.avatarUrl) ? undefined : sanitizeUrl(c.avatarUrl)) as string,
  }));

  const cleanClips = clips.map((c) => ({
    ...c,
    audioBlob: undefined,
    imageUrl: sanitizeUrl(c.imageUrl),
  }));

  const project: SavedProject = {
    id: projectId,
    title: cleanPackInfo.title || 'Untitled Dub Modpack',
    updatedAt: Date.now(),
    packInfo: cleanPackInfo,
    characters: cleanCharacters,
    clips: cleanClips,
    duration: duration || undefined,
    videoMediaName,
    videoMediaUrl: sanitizeUrl(videoMediaUrl),
    backingTrackName,
    backingTrackUrl: sanitizeUrl(backingTrackUrl),
    vocalsName,
  };

  // Automatisch aufgenommene Standbilder lassen sich jederzeit neu erzeugen — die als
  // Erstes weglassen, wenn der Speicher knapp wird.
  const withoutRegenerableFrames = (p: SavedProject): SavedProject => ({
    ...p,
    clips: p.clips.map((c) =>
      c.capturedAtTime !== undefined && c.imageUrl?.startsWith('data:') ? { ...c, imageUrl: undefined, capturedAtTime: undefined } : c
    ),
  });
  const withoutBigImages = (p: SavedProject): SavedProject => ({
    ...withoutRegenerableFrames(p),
    clips: withoutRegenerableFrames(p).clips.map((c) =>
      c.imageUrl && c.imageUrl.length > BIG_DATA_URL ? { ...c, imageUrl: undefined } : c
    ),
  });

  // Leere „New Scene“-Einträge zählen nicht mit — sonst drängten 10 Klicks auf „Create New Modpack“ alle echten Projekte samt Video hinaus
  const isBlank = (p: SavedProject) => p.title === 'New Scene' && !p.clips?.length && !p.characters?.length && !p.videoMediaName && !p.backingTrackName && !p.vocalsName;
  const existingList = getSavedProjectsList().filter((p) => p.id !== project.id && !isBlank(p));
  // In der Liste nur schlanke Kopien — die vollständige Fassung steht unter STORAGE_KEY_CURRENT
  const slim = withoutBigImages(project);
  const withoutPictures = (p: SavedProject): SavedProject => ({
    ...p,
    characters: p.characters.map((c) => (c.avatarUrl?.length > 20_000 ? { ...c, avatarUrl: undefined as unknown as string } : c)),
    clips: p.clips.map((c) => ({ ...c, imageUrl: undefined })),
  });

  // Standbilder nur mitspeichern, solange das Projekt klein bleibt: den Speicher (5 MB) teilt sich der Editor mit dem
  // Spiel. Sonst nimmt der Editor sie nach dem Öffnen neu auf.
  const current = JSON.stringify(project).length < 1_500_000 ? project : withoutRegenerableFrames(project);
  const attempts: Array<[SavedProject, SavedProject[]]> = [
    [current, [slim, ...existingList.map(withoutBigImages)].slice(0, 10)],
    [slim, [slim, ...existingList.map(withoutBigImages)].slice(0, 10)],
    // Nie wieder ganze Projekte samt Video wegwerfen: notfalls nur Bilder weglassen — die eigenen kommen gerade nach IndexedDB
    [withoutPictures(slim), [withoutPictures(slim), ...existingList.map(withoutBigImages)].slice(0, 10)],
    [withoutPictures(slim), [slim, ...existingList].map(withoutPictures).slice(0, 10)],
  ];
  let saved = false;
  picturesInLocal = picturesLeftOut = false;
  for (const [cur, list] of attempts) {
    if (trySetItem(STORAGE_KEY_CURRENT, JSON.stringify(cur)) && trySetItem(STORAGE_KEY_PROJECTS, JSON.stringify(list))) {
      saved = true;
      picturesInLocal = cur.characters.some((c) => isPicture(c.avatarUrl));
      picturesLeftOut = !picturesInLocal && project.characters.some((c) => isPicture(c.avatarUrl));
      break;
    }
  }
  if (!saved) console.warn('Could not save project to localStorage (storage full).');
  window.dispatchEvent(new CustomEvent('ss-autosave', { detail: { ok: saved } }));
  // Projekte, die aus der Liste gefallen sind, auch ihre Videos/Tonspuren im Browser-Speicher
  // löschen — sonst wuchs der Speicher mit jedem Projekt um bis zu 100 MB und lief irgendwann voll.
  if (saved) {
    try {
      const kept = new Set(getSavedProjectsList().map((p) => p.id));
      kept.add(project.id);
      for (const p of existingList) if (!kept.has(p.id)) deleteMediaFilesFromStorage(p.id).catch(() => {});
    } catch { /* egal */ }
  }

  return project;
}

export function getActiveProjectFromStorage(): SavedProject | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CURRENT);
    if (!raw) return null;
    return JSON.parse(raw) as SavedProject;
  } catch {
    return null;
  }
}

export function getSavedProjectsList(): SavedProject[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PROJECTS);
    if (!raw) return [];
    return JSON.parse(raw) as SavedProject[];
  } catch {
    return [];
  }
}

export function deleteSavedProject(id: string): void {
  try {
    const list = getSavedProjectsList();
    const updated = list.filter((p) => p.id !== id);
    localStorage.setItem(STORAGE_KEY_PROJECTS, JSON.stringify(updated));

    const current = getActiveProjectFromStorage();
    if (current && current.id === id) {
      localStorage.removeItem(STORAGE_KEY_CURRENT);
    }
    
    // Also cleanup media files from IndexedDB
    deleteMediaFilesFromStorage(id).catch(console.error);
  } catch (err) {
    console.warn('Error deleting project from storage:', err);
  }
}
