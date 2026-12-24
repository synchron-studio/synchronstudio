import { prefetchFFmpeg, terminateFFmpeg } from './utils/ffmpeg';
import type { VideoQuality } from './utils/ssExport';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { UploadPanel } from './components/UploadPanel';
import { CharacterManager } from './components/CharacterManager';
import { VideoStage } from './components/VideoStage';
import { TimelineEditor } from './components/TimelineEditor';
import { ClipInspector } from './components/ClipInspector';
import { PackMetadataModal } from './components/PackMetadataModal';
import { GuidelinesModal } from './components/GuidelinesModal';
import { HomePage } from './components/HomePage';
import { Character, MediaSource, PackInfo, TimelineClip } from './types';
import {
  SAMPLE_CHARACTERS,
  SAMPLE_CLIPS,
  SAMPLE_PACK_INFO,
  isPlaceholderAvatar,
} from './utils/sampleData';
import {
  decodeAudioFile,
  extractWaveformPeaks,
  fullLengthAudio,
  getAudioContext,
  playAudioSegment,
  probeMediaDuration,
} from './utils/audio';
import { downloadBlob, isReadableImage } from './utils/media';
import { getSmartFilenameForCharacter, reindexClipsByCharacter } from './utils/ini';
import { captureFrameAtTime, ZipExportProgress } from './utils/zipExporter';
import { effectiveSceneId, exportSynchronstudioZip } from './utils/ssExport';
import { exportChoicerVoicerPack } from './utils/cvExport';
import { importDraftZip } from './utils/zipImporter';
import { detectSpeechSegments } from './utils/detectLines';
import { clipAudioFor } from './utils/lineAudio';
import { 
  saveActiveProjectLocally, 
  STORAGE_KEY_CURRENT,
  getActiveProjectFromStorage, 
  getSavedProjectsList,
  deleteSavedProject,
  saveMediaFileToStorage,
  loadMediaFileFromStorage,
  removeMediaFileFromStorage,
  saveProjectExtras,
  withProjectExtras,
  moveOldPictures,
  SavedProject
} from './utils/projectStorage';
import { isAutoImageName, NO_LINE_PICTURE, toggleSpeaker } from './utils/clipHelpers';
import { X } from 'lucide-react';

export default function App() {
  // Navigation View State
  const [view, setView] = useState<'editor' | 'home'>('home');

  // Pack & Project State
  const [packInfo, setPackInfo] = useState<PackInfo>({
    title: 'New Scene',
    sceneId: 'newscene',
    iconFilename: '_icon.png',
    authors: ['Synchronstudio'],
    readme: 'Synchronstudio scene',
    preselectedDubCharacters: [],
  });
  const [characters, setCharacters] = useState<Character[]>([]);
  const [clips, setClips] = useState<TimelineClip[]>([]);
  const [selectedClipId, setSelectedClipId] = useState<string | undefined>();
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);

  // Genau einen Clip (oder keinen) auswählen. Vorher wurde an vielen Stellen nur selectedClipId
  // gesetzt — die alte Mehrfachauswahl blieb stehen und bezog sich auf andere Clips.
  const selectOnly = (id?: string) => {
    setSelectedClipIds(id ? [id] : []);
    setSelectedClipId(id);
  };

  const handleSelectClip = (
    clipId?: string,
    isMultiSelect = false,
    isShiftSelect = false,
    batchClipIds?: string[]
  ) => {
    if (batchClipIds !== undefined) {
      setSelectedClipIds(batchClipIds);
      setSelectedClipId(batchClipIds[0]);
      return;
    }
    if (!clipId) {
      setSelectedClipIds([]);
      setSelectedClipId(undefined);
      return;
    }

    if (isShiftSelect) {
      let currentSelected = [...selectedClipIds];
      if (selectedClipId && !currentSelected.includes(selectedClipId)) {
        currentSelected.push(selectedClipId);
      }
      if (currentSelected.includes(clipId)) {
        const updated = currentSelected.filter((id) => id !== clipId);
        setSelectedClipIds(updated);
        setSelectedClipId(updated[updated.length - 1]);
      } else {
        const updated = [...currentSelected, clipId];
        setSelectedClipIds(updated);
        setSelectedClipId(clipId);
      }
    } else {
      setSelectedClipIds([clipId]);
      setSelectedClipId(clipId);
    }
  };

  // Media Sources
  const [videoMedia, setVideoMedia] = useState<MediaSource | undefined>();
  const [backingTrackMedia, setBackingTrackMedia] = useState<MediaSource | undefined>();
  // Optionale „Vocals only“-Spur: saubere Stimmen für den Ton der exportierten Zeilen
  const [vocalsMedia, setVocalsMedia] = useState<MediaSource | undefined>();
  // Automatische Zeilenerkennung beim Hochladen (an/aus, wird gemerkt)
  const [autoDetectLines, setAutoDetectLinesState] = useState<boolean>(() => {
    try { return localStorage.getItem('ss-auto-detect-lines') !== 'off'; } catch { return true; }
  });
  const setAutoDetectLines = (on: boolean) => {
    setAutoDetectLinesState(on);
    try { localStorage.setItem('ss-auto-detect-lines', on ? 'on' : 'off'); } catch { /* egal */ }
  };
  // Welche Spur gerade vom Nutzer hochgeladen wurde und noch erkannt werden soll
  // prev = die Spur vor dem Hochladen: erst wenn die neue fertig dekodiert ist, wird erkannt
  const [pendingAutoDetect, setPendingAutoDetect] = useState<null | { kind: 'vocals' | 'video'; prev?: MediaSource }>(null);
  const [exportTitle, setExportTitle] = useState('Packing Scene (.zip)');

  // Timeline / Playback State
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  // Backing Track Solo preview toggle state
  const [isBackingTrackOnly, setIsBackingTrackOnly] = useState(false);
  const [isVocalsOnly, setIsVocalsOnly] = useState(false);

  const [projectId, setProjectId] = useState<string>(`project_${Date.now()}`);
  // Wurde in dieser Sitzung schon ein Projekt geöffnet/angelegt? Vorher zeigte
  // „Continue Editing Work“ nach dem Neuladen den LEEREN Startzustand — und das
  // automatische Speichern überschrieb damit das gespeicherte Projekt.
  const [sessionProjectLoaded, setSessionProjectLoaded] = useState(false);
  const [hasActiveProject, setHasActiveProject] = useState<boolean>(() => {
    return Boolean(getActiveProjectFromStorage());
  });

  // Auto-save project state locally whenever project details change.
  // Verzögert: beim Ziehen eines Clips ändert sich das Projekt bei jeder Mausbewegung —
  // jedes Mal alles in den localStorage zu schreiben ließ die Timeline ruckeln.
  const latestSaveRef = useRef<() => void>(() => {});
  const savedStateRef = useRef<unknown[]>([]);
  latestSaveRef.current = () => {
    if (view === 'home' || !sessionProjectLoaded) return;
    // Nichts geändert → nichts schreiben. Sonst überschrieb ein alter, unberührter Tab beim Schließen
    // (oder beim Wechsel Home → Editor) die neuere Arbeit aus einem anderen Tab.
    const state = [projectId, packInfo, characters, clips, videoMedia, backingTrackMedia, vocalsMedia, duration];
    if (state.every((v, i) => v === savedStateRef.current[i])) return;
    savedStateRef.current = state;
    const save = () => saveActiveProjectLocally(
      projectId,
      packInfo,
      characters,
      clips,
      videoMedia?.name,
      backingTrackMedia?.name,
      videoMedia?.url,
      backingTrackMedia?.url,
      duration,
      vocalsMedia?.name
    );
    save();
    // Bilder und Zeilen-Ton nach IndexedDB; erst wenn sie dort sicher liegen, aus dem kleinen localStorage nehmen
    saveProjectExtras(projectId, packInfo, characters, clips).then((stored) => { if (stored && savedStateRef.current === state) save(); });
  };
  useEffect(() => {
    if (view === 'home' || !sessionProjectLoaded) return;
    setHasActiveProject(true);
    const timer = setTimeout(() => latestSaveRef.current(), 600);
    return () => clearTimeout(timer);
  }, [projectId, packInfo, characters, clips, videoMedia, backingTrackMedia, vocalsMedia, view, duration, sessionProjectLoaded]);
  // Beim Schließen/Neuladen den letzten Stand nicht verlieren
  useEffect(() => {
    const flush = () => latestSaveRef.current();
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

  useEffect(() => { moveOldPictures(); }, []);

  // Speichern fehlgeschlagen? Einmal deutlich sagen — vorher stand das nur in der Konsole
  const saveWarnedRef = useRef(false);
  useEffect(() => {
    const onSave = (e: Event) => {
      const ok = (e as CustomEvent).detail?.ok;
      if (ok) { saveWarnedRef.current = false; return; }
      savedStateRef.current = [];   // nicht gespeichert: beim nächsten Anlass erneut versuchen
      if (saveWarnedRef.current) return;
      saveWarnedRef.current = true;
      showAlert('Your browser storage is full — this project is NOT being saved any more. Export it now with “Export Scene” and delete old projects on the home page.', 'Storage full');
    };
    window.addEventListener('ss-autosave', onSave);
    return () => window.removeEventListener('ss-autosave', onSave);
  }, []);

  // Dasselbe Projekt in zwei Tabs: Es zählt, wer zuletzt speichert — wenigstens Bescheid sagen, bevor Arbeit verloren geht
  const openIdRef = useRef('');
  openIdRef.current = view !== 'home' && sessionProjectLoaded ? projectId : '';
  const twoTabsWarnedRef = useRef('');
  useEffect(() => {
    const onOtherTab = (e: StorageEvent) => {
      const id = openIdRef.current;
      if (e.key !== STORAGE_KEY_CURRENT || !e.newValue || !id || twoTabsWarnedRef.current === id) return;
      try { if (JSON.parse(e.newValue).id !== id) return; } catch { return; }
      twoTabsWarnedRef.current = id;
      showAlert('This project is open in two tabs and was just saved in the other one. Keep only one of them open — otherwise the tab that saves last overwrites the work of the other.', 'Open in two tabs');
    };
    window.addEventListener('storage', onOtherTab);
    return () => window.removeEventListener('storage', onOtherTab);
  }, []);

  // Wiedergabe-Zustand gehört zum offenen Projekt
  const resetPlayback = () => { setIsPlaying(false); setIsBackingTrackOnly(false); setIsVocalsOnly(false); handleStopClipAudio(); };

  const handleDeleteProject = (deletedId: string) => {
    deleteSavedProject(deletedId);
    if (deletedId === projectId || !getActiveProjectFromStorage()) {
      setProjectId(`project_${Date.now()}`);
      setPackInfo({
        title: 'New Scene',
        sceneId: 'newscene',
        iconFilename: '_icon.png',
        authors: ['Synchronstudio'],
        readme: 'Synchronstudio scene',
        preselectedDubCharacters: [],
      });
      setCharacters([]);
      setClips([]);
      setVideoMedia(undefined);
      setBackingTrackMedia(undefined);
      setVocalsMedia(undefined);
      setCurrentTime(0);
      setDuration(0);
      selectOnly();
      setPendingAutoDetect(null);
      setHasActiveProject(false);
    }
  };

  const handleSelectRecentProject = async (project: SavedProject) => {
    if (project.id === projectId && sessionProjectLoaded) {
      setView('editor');
      return;
    }
    resetPlayback();
    setIsLoading(true);   // bis die Dateien da sind: kein zweiter Klick auf ein anderes Projekt
    setLoadingMessage('Opening project...');
    try { await openProject(project); } finally { setIsLoading(false); }
  };

  const openProject = async (project: SavedProject) => {
    project = await withProjectExtras(project);   // Bilder und importierter Zeilen-Ton liegen in IndexedDB
    setSessionProjectLoaded(true);
    // Medien des vorherigen Projekts nicht ins neue übernehmen, solange dessen Dateien noch laden
    setVideoMedia(undefined);
    setBackingTrackMedia(undefined);
    setVocalsMedia(undefined);
    setPendingAutoDetect(null);

    setProjectId(project.id);
    setPackInfo(project.packInfo);
    setCharacters(project.characters || []);
    setClips(project.clips || []);
    setDuration(project.duration || 0);
    setHasActiveProject(true);
    
    // Check IndexedDB for persisted media
    const persistedVideo = await loadMediaFileFromStorage(project.id, 'video');
    const persistedBackingTrack = await loadMediaFileFromStorage(project.id, 'backingTrack');
    const persistedVocals = await loadMediaFileFromStorage(project.id, 'vocals');

    const missingFiles: string[] = [];
    
    if (project.videoMediaName && !persistedVideo) missingFiles.push(project.videoMediaName);
    if (project.backingTrackName && !persistedBackingTrack) missingFiles.push(project.backingTrackName);
    const lostVocals = !persistedVocals && project.vocalsName ? project.vocalsName : '';
    setMissingVocals(lostVocals);
    if (lostVocals && !missingFiles.includes(lostVocals)) missingFiles.push(lostVocals);
    
    project.characters?.forEach(c => {
      const charName = c.originalFilename || c.avatarFilename;
      if (charName && !c.avatarUrl) {
        if (!missingFiles.includes(charName)) missingFiles.push(charName);
      }
    });
    
    if (project.packInfo) {
      const icon = project.packInfo.iconFilename || (project.packInfo as any).iconPath;
      if (icon && !project.packInfo.iconUrl && !project.packInfo.iconBlob && project.packInfo.hasCustomIcon) {
        const iconName = icon.split(/[/\\]/).pop();
        if (iconName && !missingFiles.includes(iconName)) missingFiles.push(iconName);
      }
      const filler = project.packInfo.fillerImageFilename || (project.packInfo as any).fillerImagePath;
      if (filler && !project.packInfo.fillerImageUrl && !project.packInfo.fillerImageBlob && project.packInfo.hasCustomFiller) {
        const fillerName = filler.split(/[/\\]/).pop();
        if (fillerName && !missingFiles.includes(fillerName)) missingFiles.push(fillerName);
      }
    }

    if (project.clips) {
      project.clips.forEach(clip => {
        const clipImg = clip.originalImageFilename || clip.imageFilename;
        if (
          clipImg &&
          clipImg !== 'default.png' &&
          (clip.originalImageFilename || !isAutoImageName(clipImg, clip, project.characters || [])) &&
          !clip.imageUrl
        ) {
          if (!missingFiles.includes(clipImg)) {
            missingFiles.push(clipImg);
          }
        }
      });
    }
    
    if (missingFiles.length > 0) {
      setMissingFilesPrompt(missingFiles);
    }

    // Attempt to load from persisted IndexedDB blobs if they exist
    if (persistedVideo && (persistedVideo instanceof File || persistedVideo instanceof Blob)) {
      // If it lost its File type during IndexedDB serialization, wrap it
      const vFile = persistedVideo instanceof File 
        ? persistedVideo 
        : new File([persistedVideo], project.videoMediaName || 'dub_video.mp4', { type: persistedVideo.type || 'video/mp4' });
      // Re-trigger the processing to restore perfectly (unter der ID DIESES Projekts speichern)
      handleUploadVideo(vFile, project.id, false);
    } else if (project.videoMediaUrl || project.videoMediaName) {
      setVideoMedia({
        name: project.videoMediaName || 'dub_video.mp4',
        url: project.videoMediaUrl || '',
        duration: project.duration || 0,
      });
    } else {
      setVideoMedia(undefined);
    }

    if (persistedBackingTrack && (persistedBackingTrack instanceof File || persistedBackingTrack instanceof Blob)) {
      const bFile = persistedBackingTrack instanceof File 
        ? persistedBackingTrack 
        : new File([persistedBackingTrack], project.backingTrackName || '_backing_track.wav', { type: persistedBackingTrack.type || 'audio/wav' });
      handleUploadBackingTrack(bFile, project.id, false);
    } else if (project.backingTrackUrl || project.backingTrackName) {
      setBackingTrackMedia({
        name: project.backingTrackName || '_backing_track.wav',
        url: project.backingTrackUrl || '',
        duration: project.duration || 0,
      });
    } else {
      setBackingTrackMedia(undefined);
    }

    if (persistedVocals && (persistedVocals instanceof File || persistedVocals instanceof Blob)) {
      const vocFile = persistedVocals instanceof File
        ? persistedVocals
        : new File([persistedVocals], project.vocalsName || 'vocals.wav', { type: persistedVocals.type || 'audio/wav' });
      handleUploadVocals(vocFile, project.id, false);
    } else {
      setVocalsMedia(undefined);
    }

    setCurrentTime(0);
    selectOnly(project.clips?.[0]?.id);
    setView('editor');
  };

  const handleCreateNewProject = () => {
    handleResetBlank(false);
  };

  // Modals & Export Progress
  const [isMetadataOpen, setIsMetadataOpen] = useState(false);
  const [isGuidelinesOpen, setIsGuidelinesOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ZipExportProgress | null>(null);
  const [missingFilesPrompt, setMissingFilesPrompt] = useState<string[]>([]);
  const [missingVocals, setMissingVocals] = useState('');   // Name der fehlenden „Vocals only“-Spur
  // Zähler statt Ja/Nein: Video und Tonspuren laden gleichzeitig, die schnellere blendete den Hinweis sonst zu früh aus
  const [loadingCount, setLoadingCount] = useState(0);
  const isLoading = loadingCount > 0;
  const setIsLoading = useCallback((on: boolean) => setLoadingCount((n) => Math.max(0, n + (on ? 1 : -1))), []);
  const [loadingMessage, setLoadingMessage] = useState('Loading...');

  const [customModal, setCustomModal] = useState<{
    isOpen: boolean;
    title: string;
    message: React.ReactNode;
    type: 'alert' | 'confirm';
    onConfirm?: () => void;
  }>({
    isOpen: false,
    title: '',
    message: '',
    type: 'alert',
  });

  const showAlert = (message: React.ReactNode, title = 'Notice') => {
    setCustomModal({
      isOpen: true,
      title,
      message,
      type: 'alert',
    });
  };

  const showConfirm = (message: React.ReactNode, onConfirm: () => void, title = 'Confirm Action') => {
    setCustomModal({
      isOpen: true,
      title,
      message,
      type: 'confirm',
      onConfirm,
    });
  };

  // Audio Playback Ref for clip solo preview
  const activeAudioPlaybackRef = useRef<{ stop: () => void } | null>(null);
  const previewRunRef = useRef(0);
  const [isPlayingClipAudio, setIsPlayingClipAudio] = useState(false);

  // Set favicon dynamically
  useEffect(() => {
    const faviconUrl = "./icon.svg";
    let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement;
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.type = "image/svg+xml";
    link.href = faviconUrl;

    let appleLink = document.querySelector("link[rel='apple-touch-icon']") as HTMLLinkElement;
    if (appleLink) {
      appleLink.href = faviconUrl;
    }
  }, []);

  // Datei neben ein Feld fallen gelassen: der Browser würde sonst statt des Editors die Datei öffnen
  useEffect(() => {
    const stop = (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => { window.removeEventListener('dragover', stop); window.removeEventListener('drop', stop); };
  }, []);

  // Playhead Clock tick during playback (Only if NO video is driving the time)
  useEffect(() => {
    if (!isPlaying || videoMedia?.url) return;

    let animationFrameId: number;
    let lastTime = performance.now();

    const updateClock = (now: number) => {
      const delta = (now - lastTime) / 1000;
      setCurrentTime((prev) => {
        const next = prev + delta;
        if (next >= duration) {
          setIsPlaying(false);
          return duration;
        }
        return next;
      });
      lastTime = now;
      animationFrameId = requestAnimationFrame(updateClock);
    };

    lastTime = performance.now();
    animationFrameId = requestAnimationFrame(updateClock);

    return () => {
      if (animationFrameId) cancelAnimationFrame(animationFrameId);
    };
  }, [isPlaying, duration, videoMedia?.url]);

  const handlePlayPause = () => {
    if (!isPlaying && duration > 0 && currentTime >= duration - 0.1) {
      setCurrentTime(0);
    }
    handleStopClipAudio();   // Vorhören und Video liefen sonst übereinander
    setIsPlaying((prev) => !prev);
  };

  // Keyboard Shortcuts (Space bar for play/pause, S for split)
  const spaceHandledRef = useRef(false);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (
        (target instanceof HTMLInputElement && target.type !== 'range') ||   // der Zeitregler behält nach dem Ziehen den Fokus
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
      ) {
        return; // Don't trigger shortcuts when typing in inputs
      }
      if (view !== 'editor' || e.ctrlKey || e.metaKey || e.altKey) return;   // z. B. Strg+S teilte sonst den Clip
      if (document.querySelector('.fixed.inset-0.z-50, .fixed.inset-0.z-\\[60\\], .fixed.inset-0.z-\\[70\\]')) return;   // ein Dialog ist offen

      if (e.code === 'Space') {
        e.preventDefault();
        spaceHandledRef.current = true;
        if (videoMedia && !e.repeat) {
          handlePlayPause();
        }
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        if (videoMedia) {
          // Since handleSplitAtPlayhead is not memoized and depends on many things,
          // we'll trigger a custom event or just use a ref. 
          // Actually, we can dispatch a custom event.
          document.dispatchEvent(new CustomEvent('split-clip-shortcut'));
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPlaying, duration, currentTime, videoMedia, view]);

  useEffect(() => {
    const handleKeyUp = (e: KeyboardEvent) => {
      // Firefox klickt den fokussierten Knopf erst beim LOSLASSEN der Leertaste (trotz preventDefault beim Drücken):
      // nach einem Klick auf Play schaltete die Leertaste dort zweimal um
      if (e.code === 'Space' && spaceHandledRef.current) { spaceHandledRef.current = false; e.preventDefault(); }
    };
    window.addEventListener('keyup', handleKeyUp);
    return () => window.removeEventListener('keyup', handleKeyUp);
  }, []);

  useEffect(() => {
    const handleSplit = () => handleSplitAtPlayhead();
    document.addEventListener('split-clip-shortcut', handleSplit);
    return () => document.removeEventListener('split-clip-shortcut', handleSplit);
  }, [clips, currentTime, selectedClipId, characters, duration, videoMedia]);

  useEffect(() => {
    const handleContext = (e: MouseEvent) => {
      // Allow context menu in inputs
      if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement).tagName)) {
        return;
      }
      e.preventDefault();
    };
    document.addEventListener('contextmenu', handleContext);
    return () => document.removeEventListener('contextmenu', handleContext);
  }, []);

  // Find active clip at current playhead time
  const activeClip = clips.find(
    (c) => currentTime >= c.startTime && currentTime <= c.endTime
  );

  // Selected clip object
  const selectedClip = clips.find((c) => c.id === selectedClipId);

  // Anderes Video eingesetzt: Standbilder daraus neu aufnehmen (sonst blieben die des alten Videos), und
  // Zeilen hinter dem neuen Ende melden — auf der Timeline sind sie nicht mehr erreichbar, wurden aber exportiert
  const afterVideoChange = (length: number, targetProjectId: string) => {
    if (targetProjectId !== projectId) return;   // nur beim Hochladen, nicht beim Import eines Projekts
    setClips((prev) => prev.map((c) => (c.capturedAtTime === undefined ? c : { ...c, capturedAtTime: undefined })));
    const late = clips.filter((c) => c.startTime >= length - 0.1).map((c) => c.id);
    if (late.length) showConfirm(`${late.length} line(s) start after the end of this video (${length.toFixed(1)} s) and cannot be reached on the timeline any more. Delete them?`, () => handleDeleteClips(late), 'Lines outside the video');
  };

  // Datei für das nächste Öffnen ablegen. Klappt das nicht (Speicher voll oder gesperrt), einmal sagen
  const storeMedia = async (targetProjectId: string, kind: 'video' | 'backingTrack' | 'vocals', file: File) => {
    if (await saveMediaFileToStorage(targetProjectId, kind, file)) return;
    showAlert(`“${file.name}” could not be stored in this browser (storage full or blocked). You can go on working, but after a reload you will be asked for this file again — keep it.`, 'Not stored');
  };

  // Upload Video File Handler
  // targetProjectId: beim Öffnen/Importieren eines Projekts ist `projectId` hier noch der
  // ALTE Wert (State-Update kommt erst später an) — das Video landete dadurch im
  // Speicher des vorherigen Projekts und überschrieb dort dessen Video.
  const handleUploadVideo = async (file: File, targetProjectId: string = projectId, store = true) => {
    setIsLoading(true);
    setLoadingMessage('Processing and decoding video file...');
    try {
      const ext = (file.name.split('.').pop() || 'mp4').toLowerCase();
      const type = file.type || (ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4');
      const renamedFile = new File([file], `dub_video.${ext}`, { type });
      const dataUrl = URL.createObjectURL(renamedFile);
      if (videoMedia?.url?.startsWith('blob:') && videoMedia.url !== dataUrl) {
        const oldUrl = videoMedia.url;
        setTimeout(() => URL.revokeObjectURL(oldUrl), 5000);
      }

      // Save media to IndexedDB for offline persistence across sessions
      if (store) storeMedia(targetProjectId, 'video', renamedFile);   // beim Öffnen nicht: die Datei kommt gerade von dort

      try {
        // Lange Videos (> 8 min) mit 22 kHz dekodieren, sonst droht ein Absturz aus Speichermangel
        const probed = await probeMediaDuration(dataUrl, 'video');
        let audioBuffer = await decodeAudioFile(renamedFile, probed > 480 ? { sampleRate: 22050 } : undefined);
        // Ton kürzer als das Bild: vielleicht beginnt er nur später — das weiß allein die Video-Engine
        if (probed - audioBuffer.duration > 0.1) audioBuffer = (await fullLengthAudio(renamedFile, probed, probed > 480)) || audioBuffer;
        // Das Bild bestimmt die Länge: endet der Ton früher, war die Timeline sonst zu kurz
        const fileDuration = probed || audioBuffer.duration;
        const filled = Math.max(1, Math.round(1200 * Math.min(1, audioBuffer.duration / fileDuration)));
        // Lange Videos brauchen mehr Punkte: bei festen 1200 war in 10 Minuten jeder Balken eine halbe Sekunde breit
        const detail = Math.min(13, Math.max(1, Math.round(fileDuration / 30)));
        const peaks = extractWaveformPeaks(audioBuffer, filled * detail).concat(new Array((1200 - filled) * detail).fill(0));

        setVideoMedia({
          type: 'video',
          file: renamedFile,
          url: dataUrl,
          name: renamedFile.name,
          duration: fileDuration,
          audioBuffer,
          waveformPeaks: peaks,
        });

        setDuration(Number(fileDuration.toFixed(3)));
        afterVideoChange(fileDuration, targetProjectId);
        prefetchFFmpeg();   // Video-Engine schon mal laden — der Export startet dann ohne Wartezeit
      } catch {
        await new Promise<void>((resolve) => {
          const videoEl = document.createElement('video');
          videoEl.src = dataUrl;
          videoEl.onloadedmetadata = async () => {
            // Browser-Aufnahmen (MediaRecorder) haben keine Länge im Kopf: duration = Infinity.
            // Damit liefen die Zeitleisten-Schleifen endlos und der Tab hing.
            if (!Number.isFinite(videoEl.duration)) {
              await new Promise<void>((done) => {
                videoEl.ondurationchange = () => { if (Number.isFinite(videoEl.duration)) done(); };
                setTimeout(done, 4000);
                videoEl.currentTime = 1e7;
              });
            }
            const vidDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 20;
            setVideoMedia({
              type: 'video',
              file: renamedFile,
              url: dataUrl,
              name: renamedFile.name,
              duration: vidDur,
            });
            setDuration(Number(vidDur.toFixed(3)));
            afterVideoChange(vidDur, targetProjectId);
            resolve();
          };
          videoEl.onerror = () => {
            // Browser kann das Video nicht lesen (z. B. H.265 oder fehlende Codecs). Vorher blieb
            // die Timeline dann stillschweigend 0 s lang und nichts funktionierte.
            setVideoMedia({
              type: 'video',
              file: renamedFile,
              url: dataUrl,
              name: renamedFile.name,
              duration: 20,
            });
            setDuration(20);
            showAlert('This browser cannot read this video (codec not supported). Try Chrome or Edge, or convert it to a standard H.264 MP4 first.', 'Video format');
            resolve();
          };
        });
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  };

  // Upload Backing Track Handler
  const handleUploadBackingTrack = async (file: File, targetProjectId: string = projectId, store = true) => {
    setIsLoading(true);
    setLoadingMessage('Processing and decoding backing track...');
    try {
      const dataUrl = URL.createObjectURL(file);

      // Save media to IndexedDB for offline persistence across sessions
      if (store) storeMedia(targetProjectId, 'backingTrack', file);

      try {
        const probed = await probeMediaDuration(dataUrl, 'audio');
        const audioBuffer = await decodeAudioFile(file, probed > 480 ? { sampleRate: 22050 } : undefined);
        const fileDuration = audioBuffer.duration;

        setBackingTrackMedia({
          type: 'audio',
          file,
          url: dataUrl,
          name: file.name,
          duration: fileDuration,
          audioBuffer,
        });
      } catch {
        setBackingTrackMedia({
          type: 'audio',
          file,
          url: dataUrl,
          name: file.name,
          duration: duration || 20,
        });
        showAlert('This browser cannot read this backing track — it stays silent here and the export may fail. Please use a WAV or MP3 file.', 'Backing track');
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  };

  // Upload „Vocals only“-Spur (optional)
  const handleUploadVocals = async (file: File, targetProjectId: string = projectId, store = true) => {
    setIsLoading(true);
    setLoadingMessage('Decoding vocals track...');
    const url = URL.createObjectURL(file);
    try {
      const probed = await probeMediaDuration(url, 'audio');
      const audioBuffer = await decodeAudioFile(file, probed > 480 ? { sampleRate: 22050 } : undefined);
      if (store) storeMedia(targetProjectId, 'vocals', file);
      setVocalsMedia({ type: 'audio', file, url, name: file.name, duration: audioBuffer.duration, audioBuffer });
    } catch (err) {
      console.error(err);
      URL.revokeObjectURL(url);
      showAlert('This vocals file could not be decoded. Please use WAV, MP3 or OGG.', 'Vocals track');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveVocals = () => {
    if (vocalsMedia?.url) URL.revokeObjectURL(vocalsMedia.url);
    setVocalsMedia(undefined);
    removeMediaFileFromStorage(projectId, 'vocals');   // sonst taucht sie beim nächsten Öffnen wieder auf
  };

  // Unlesbare Bilder (z. B. HEIC mit .jpg-Namen) melden, statt ein kaputtes Bild zu übernehmen
  const isReadablePicture = async (file: File) => {
    if (await isReadableImage(file)) return true;
    showAlert('This picture cannot be read. Please use a PNG, JPG or WebP file.', 'Picture');
    return false;
  };

  // Pack Icon & Filler Uploads
  const handleUploadPackIcon = async (file: File) => {
    setIsLoading(true);
    setLoadingMessage('Uploading modpack icon...');
    if (!(await isReadablePicture(file))) { setIsLoading(false); return; }
    const ext = file.name.split('.').pop() || 'png';
    const cleanExt = ext.toLowerCase() === 'jpeg' ? 'jpg' : ext.toLowerCase();
    const standardName = `_icon.${cleanExt}`;
    setPackInfo((prev) => ({
      ...prev,
      iconFilename: standardName,
      iconUrl: URL.createObjectURL(file),
      iconBlob: file,
      hasCustomIcon: true,
    }));
    setIsLoading(false);
  };

  const handleUploadFillerImage = async (file: File) => {
    setIsLoading(true);
    setLoadingMessage('Uploading modpack filler image...');
    if (!(await isReadablePicture(file))) { setIsLoading(false); return; }
    const ext = file.name.split('.').pop() || 'png';
    const cleanExt = ext.toLowerCase() === 'jpeg' ? 'jpg' : ext.toLowerCase();
    const standardName = `_pack_filler_image.${cleanExt}`;
    setPackInfo((prev) => ({
      ...prev,
      fillerImageFilename: standardName,
      fillerImageUrl: URL.createObjectURL(file),
      fillerImageBlob: file,
      hasCustomFiller: true,
    }));
    setIsLoading(false);
  };

  // Character Management
  const handleAddCharacter = (char: Character) => {
    setCharacters((prev) => [...prev, char]);
    if (packInfo.preselectedDubCharacters.length === 0) {
      setPackInfo((prev) => ({
        ...prev,
        preselectedDubCharacters: [char.name],
      }));
    }
  };

  const handleUpdateCharacter = (charId: string, updatedChar: Character, oldCharName: string) => {
    const before = characters.find((c) => c.id === charId);
    setCharacters((prev) =>
      prev.map((c) => (c.id === charId ? updatedChar : c))
    );

    const oldNameTrim = oldCharName.trim();
    const newNameTrim = updatedChar.name.trim();

    if (oldNameTrim !== newNameTrim) {
      setPackInfo((prev) => ({
        ...prev,
        preselectedDubCharacters: prev.preselectedDubCharacters.map((n) =>
          n === oldNameTrim ? newNameTrim : n
        ),
      }));

      const oldClean = oldNameTrim.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const newClean = newNameTrim.toLowerCase().replace(/[^a-z0-9]+/g, '_');

      setClips((prevClips) =>
        reindexClipsByCharacter(prevClips.map((c) => {
          if (!c.dubCharacters.includes(oldNameTrim)) return c;

          const updatedDubChars = c.dubCharacters.map((n) =>
            n === oldNameTrim ? newNameTrim : n
          );

          const primaryChar = updatedDubChars[0];
          const newFilename = primaryChar
            ? getSmartFilenameForCharacter(primaryChar, prevClips, c.id)
            : c.filename;

          let newImgFilename = c.imageFilename;
          if (c.imageFilename) {
            if (
              c.imageFilename === `${oldClean}.png` ||
              c.imageFilename === `${oldClean}_avatar.png` ||
              c.imageFilename === before?.avatarFilename ||
              c.imageFilename.includes(oldClean)
            ) {
              const oldExt = c.imageFilename.split('.').pop() || 'png';
              newImgFilename = `${newClean}.${oldExt}`;
            }
          } else {
            newImgFilename = `${newClean}.png`;
          }

          return {
            ...c,
            dubCharacters: updatedDubChars,
            filename: newFilename,
            imageFilename: newImgFilename,
          };
        }), characters.map((c) => (c.id === charId ? updatedChar : c)))
      );
    } else {
      const cleanName = newNameTrim.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      setClips((prevClips) =>
        prevClips.map((c) => {
          if (c.dubCharacters.includes(newNameTrim)) {
            let newImgFilename = c.imageFilename || `${cleanName}.png`;
            if (updatedChar.avatarFilename) {
              newImgFilename = updatedChar.avatarFilename;
            }
            return { ...c, imageFilename: newImgFilename };
          }
          return c;
        })
      );
    }

    // Neues Bild gewählt: die Zeilen dieser Figur zeigen es auch. Nicht bei „Upload Project Files“ (avatarFile) — dort wird nur Fehlendes nachgereicht.
    if (!updatedChar.avatarFile && !isPlaceholderAvatar(updatedChar.avatarUrl) && updatedChar.avatarUrl !== before?.avatarUrl) {
      setClips((prev) => prev.map((c) => (c.dubCharacters[0] === newNameTrim ? { ...c, ...NO_LINE_PICTURE, imageFilename: updatedChar.avatarFilename } : c)));
    }
  };

  const handleRemoveCharacter = (id: string) => {
    const char = characters.find((c) => c.id === id);
    if (!char) return;
    setCharacters((prev) => prev.filter((c) => c.id !== id));
    setPackInfo((prev) => ({
      ...prev,
      preselectedDubCharacters: prev.preselectedDubCharacters.filter((n) => n !== char.name),
    }));
  };

  const handleTogglePreselected = (charName: string) => {
    setPackInfo((prev) => {
      const isSelected = prev.preselectedDubCharacters.includes(charName);
      return {
        ...prev,
        preselectedDubCharacters: isSelected
          ? prev.preselectedDubCharacters.filter((c) => c !== charName)
          : [...prev.preselectedDubCharacters, charName],
      };
    });
  };

  const handleAssignToActiveClip = (charName: string, addToOthers = false) => {
    if (!selectedClipId) return;
    setClips((prev) =>
      prev.map((c) => {
        if (c.id === selectedClipId) {
          const updatedChars = toggleSpeaker(c.dubCharacters, charName, addToOthers);
          const speaker = characters.find((ch) => ch.name === updatedChars[0]);
          const sameSpeaker = updatedChars[0] === c.dubCharacters[0];
            
          let updatedFilename = c.filename;
          const primaryChar = updatedChars[0];
          if (primaryChar) {
            updatedFilename = getSmartFilenameForCharacter(primaryChar, prev, c.id);
          }
          
          return {
            ...c,
            dubCharacters: updatedChars,
            filename: updatedFilename,
            // wie im Clip Inspector — sonst blieb der Bildname der alten Figur und wurde später als fehlende Datei verlangt
            imageFilename: speaker?.avatarFilename || (sameSpeaker ? c.imageFilename : 'default.png'),
            ...(sameSpeaker ? {} : NO_LINE_PICTURE),
            autoDetected: undefined,
          };
        }
        return c;
      })
    );
  };

  // Clip Operations
  const handleUpdateClip = useCallback(
    (clipId: string, updates: Partial<TimelineClip>) => {
      setClips((prev) =>
        prev.map((clip) => {
          if (clip.id !== clipId) return clip;
          const next = { ...clip, ...updates, autoDetected: undefined };   // ab jetzt eine eigene Zeile
          if (updates.endTime !== undefined && duration > 0) next.endTime = Math.min(duration, next.endTime);
          // Start/Ende per Knopf verschoben: der Dub-Zeitpunkt muss mit, sonst exportierte
          // der Editor weiter die alte Startzeit
          if (!updates.dubTimestamps && (updates.startTime !== undefined || updates.endTime !== undefined)) {
            next.dubTimestamps = clip.dubTimestamps.map((ts) =>
              Math.abs(ts - clip.startTime) < 0.005 ? next.startTime : Math.max(next.startTime, Math.min(next.endTime, ts))
            );
          }
          return next;
        })
      );
    },
    [duration]
  );

  const captureFrameAtTimeLocal = (time: number): Promise<string> => {
    return captureFrameAtTime(time, videoMedia?.url);
  };

  // Effect to automatically sync auto-screenshot filenames and capture frames
  useEffect(() => {
    const autoScreenshotChars = new Set(
      characters.filter((c) => c.autoScreenshot).map((c) => c.name)
    );

    // 1. Synchronously check and align the filenames
    let needsFilenameUpdate = false;
    const alignedClips = clips.map((clip) => {
      const primaryChar = clip.dubCharacters[0];
      if (primaryChar && autoScreenshotChars.has(primaryChar)) {
        const charClips = clips
          .filter((c) => c.dubCharacters[0] === primaryChar)
          .sort((a, b) => a.startTime - b.startTime);
        const index = charClips.findIndex((c) => c.id === clip.id);
        const count = index >= 0 ? index + 1 : 1;
        const cleanChar = primaryChar
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '');
        const expectedFilename = `${cleanChar}_frame_${count}.png`;

        if (clip.imageFilename !== expectedFilename) {
          needsFilenameUpdate = true;
          return { ...clip, imageFilename: expectedFilename };
        }
      }
      return clip;
    });

    if (needsFilenameUpdate) {
      setClips(alignedClips);
      return;
    }

    // 2. Asynchronously check if any clip needs a frame capture
    const clipsToCapture = clips.filter((clip) => {
      const primaryChar = clip.dubCharacters[0];
      const charObj = characters.find((c) => c.name === primaryChar);
      if (!charObj?.autoScreenshot) return false;

      const needsCapture =
        !clip.imageUrl ||
        !clip.imageUrl.startsWith('data:image/') ||
        clip.capturedAtTime === undefined ||
        Math.abs(clip.capturedAtTime - clip.startTime) > 0.05;

      return needsCapture;
    });

    if (!clipsToCapture.length || !videoMedia?.url) return;
    let cancelled = false;
    // Kurz warten (beim Ziehen ändert sich der Clip ständig). Schlägt ein Bild fehl, das nächste
    // versuchen — vorher blockierte ein Fehlschlag alle weiteren.
    const timer = setTimeout(async () => {
      for (const clip of clipsToCapture) {
        const imgUrl = await captureFrameAtTimeLocal(clip.startTime).catch(() => '');
        if (cancelled) return;
        if (!imgUrl) continue;
        setClips((prev) =>
          prev.map((c) => (c.id === clip.id ? { ...c, imageUrl: imgUrl, capturedAtTime: clip.startTime } : c))
        );
        return;   // löst diesen Effekt für den nächsten Clip neu aus
      }
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [clips, characters, videoMedia?.url]);

  const handleClipDragEnd = (clipId: string) => {
    // Handled automatically by the sync effect!
  };

  const handleDeleteClip = (clipId: string) => {
    handleDeleteClips([clipId]);
  };

  const handleDeleteClips = (clipIds: string[]) => {
    setClips((prev) => reindexClipsByCharacter(prev.filter((c) => !clipIds.includes(c.id)), characters));
    const rest = selectedClipIds.filter((id) => !clipIds.includes(id));
    setSelectedClipIds(rest);
    if (selectedClipId && clipIds.includes(selectedClipId)) setSelectedClipId(rest[rest.length - 1]);
  };

  const handleAddClipAtPlayhead = () => {
    if (!videoMedia) return;
    const defaultChar = packInfo.preselectedDubCharacters[0] || characters[0]?.name || 'person1';
    const newFilename = getSmartFilenameForCharacter(defaultChar, clips);
    const charObj = characters.find((c) => c.name === defaultChar);
    const autoImage = charObj
      ? (charObj.avatarFilename || `${charObj.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_avatar.png`)
      : 'default.png';

    let targetStart = Number(currentTime.toFixed(3));
    let targetEnd = Number(Math.min(duration, targetStart + 3.0).toFixed(3));

    // Ensure target clip cannot extend past timeline and has minimum 0.5s duration
    if (targetEnd - targetStart < 0.5) {
      targetEnd = duration;
      targetStart = Math.max(0, Number((duration - 0.5).toFixed(3)));
    }

    
    let splitImageUrl = undefined;
    if (charObj?.autoScreenshot) {
      const videoEl = document.getElementById('main-video-player') as HTMLVideoElement;
      if (videoEl) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = videoEl.videoWidth;
          canvas.height = videoEl.videoHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(videoEl, 0, 0);
            splitImageUrl = canvas.toDataURL('image/jpeg', 0.8);
          }
        } catch (e) {
          console.warn('Could not capture frame', e);
        }
      }
    }

    const newClip: TimelineClip = {
      id: `clip_${Date.now()}`,
      filename: newFilename,
      startTime: targetStart,
      endTime: targetEnd,
      dubTimestamps: [targetStart],
      dubCharacters: [defaultChar],
      caption: '',
      imageFilename: autoImage,
      ...(splitImageUrl ? { imageUrl: splitImageUrl } : {}),
      volume: 1,
    };

    setClips((prev) => reindexClipsByCharacter([...prev, newClip], characters));
    selectOnly(newClip.id);
  };

  const handleExportDraft = () => {
    const cleanTitle = packInfo.title ? packInfo.title.toLowerCase().replace(/[^a-z0-9]+/g, '_') : 'modpack_draft';
    const draftData = {
      format: 'Synchronstudio Scene Editor Draft',
      version: '1.0',
      app: 'Synchronstudio Scene Editor',
      packInfo: {
        title: packInfo.title || 'Untitled Dub Modpack',
        iconFilename: packInfo.iconFilename || '_icon.png',
        iconPath: packInfo.iconFile?.name || packInfo.iconFilename || '_icon.png',
        authors: packInfo.authors,
        readme: packInfo.readme,
        preselectedDubCharacters: packInfo.preselectedDubCharacters,
        fillerImageFilename: packInfo.fillerImageFilename || '_pack_filler_image.png',
        fillerImagePath: packInfo.fillerImageFile?.name || packInfo.fillerImageFilename || '_pack_filler_image.png',
        disableDubTimestamps: packInfo.disableDubTimestamps,
        captionOffset: packInfo.captionOffset,
        captionAlign: packInfo.captionAlign,
        sceneId: packInfo.sceneId,
        hasCustomIcon: !!packInfo.iconUrl,
        hasCustomFiller: !!packInfo.fillerImageUrl,
        cvVideoFormat: packInfo.cvVideoFormat,
        excludeVideo: packInfo.excludeVideo,
        excludeDraftJson: packInfo.excludeDraftJson,
      },
      // Nur nennen, was es gibt — sonst fragte der Import nach Dateien, die nie da waren
      videoPath: videoMedia?.file?.name || videoMedia?.name,
      videoMediaName: videoMedia?.name,
      backingTrackPath: backingTrackMedia?.file?.name || backingTrackMedia?.name,
      backingTrackName: backingTrackMedia?.name,
      vocalsName: vocalsMedia?.name,
      characters: characters.map(({ avatarUrl, ...c }) => {
        // Strip out any avatarPath from old drafts to prevent C:/ paths
        const { avatarPath: _oldAvatarPath, ...charData } = c as any;
        return {
          ...charData,
          // Nur bei echtem Bild — sonst fragte der Import nach Dateien, die es nie gab
          avatarPath: isPlaceholderAvatar(avatarUrl) ? undefined
            : c.avatarFile?.name || c.originalFilename || c.avatarFilename || `${c.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_avatar.png`,
        };
      }),
      clips: clips.map(({ imageUrl, audioBlob, ...c }) => {
        const { audioPath: _ap, imagePath: _ip, ...clipData } = c as any;
        return clipData;
      }),
      duration,
      updatedAt: Date.now(),
    };

    const jsonStr = JSON.stringify(draftData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    downloadBlob(blob, `${cleanTitle}.cvmmd`);
    const voices = clips.filter((c) => c.audioBlob).length;
    if (voices) showAlert(`The draft does NOT contain the voices of ${voices} line(s) — they came with the ZIP you opened. Keep that ZIP or use “Export Scene”, which includes them.`, 'Voices not included');
  };

  const handleDuplicateClip = (clipId: string) => {
    if (!videoMedia) return;
    const sourceClip = clips.find((c) => c.id === clipId);
    if (!sourceClip) return;

    const clipDuration = sourceClip.endTime - sourceClip.startTime;
    let newStart = Number(sourceClip.endTime.toFixed(3));
    if (newStart + clipDuration > duration) {   // sonst entstand am Ende ein Schnipsel von ein paar Millisekunden
      newStart = Math.max(0, Number((duration - clipDuration).toFixed(3)));
    }
    const newEnd = Number(Math.min(duration, newStart + clipDuration).toFixed(3));
    const shift = newStart - sourceClip.startTime;
    const firstChar = sourceClip.dubCharacters[0] || characters[0]?.name || 'person1';
    const newFilename = getSmartFilenameForCharacter(firstChar, clips);

    const dupClip: TimelineClip = {
      ...sourceClip,
      id: `clip_${Date.now()}`,
      filename: newFilename,
      startTime: newStart,
      endTime: newEnd,
      dubTimestamps: [newStart],
      // der eigene Ton zieht mit um — sonst lag er woanders und die Kopie hatte nur Musik
      ...(sourceClip.audioBlob ? { audioStart: (sourceClip.audioStart ?? sourceClip.startTime) + shift, audioEnd: (sourceClip.audioEnd ?? sourceClip.endTime) + shift } : {}),
      autoDetected: undefined,
    };

    setClips((prev) => reindexClipsByCharacter([...prev, dupClip], characters));
    selectOnly(dupClip.id);
  };

  const handleSplitAtPlayhead = () => {
    if (!videoMedia) return;
    const canSplit = (c: TimelineClip) => currentTime > c.startTime + 0.5 && currentTime < c.endTime - 0.5;
    // Bei überlappenden Clips den ausgewählten teilen, nicht irgendeinen
    const clipToSplit = clips.find((c) => c.id === selectedClipId && canSplit(c)) || clips.find(canSplit);

    if (!clipToSplit) {
      return;
    }

    const splitPoint = Number(currentTime.toFixed(3));
    const firstChar = clipToSplit.dubCharacters[0] || characters[0]?.name || 'person1';
    const rightFilename = getSmartFilenameForCharacter(firstChar, clips, clipToSplit.id);
    const charObj = characters.find((c) => c.name === firstChar);

    let splitImageFilename = clipToSplit.imageFilename;
    let splitImageUrl = clipToSplit.imageUrl;

    if (charObj?.autoScreenshot) {
      const videoEl = document.getElementById('main-video-player') as HTMLVideoElement;
      if (videoEl) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = videoEl.videoWidth;
          canvas.height = videoEl.videoHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(videoEl, 0, 0);
            splitImageUrl = canvas.toDataURL('image/jpeg', 0.8);
            // The imageFilename will be automatically updated by reindexClipsByCharacter
          }
        } catch (e) {
          console.warn('Could not capture frame', e);
        }
      }
    }

    // Left clip segment
    const leftClip: TimelineClip = {
      ...clipToSplit,
      endTime: splitPoint,
      dubTimestamps: clipToSplit.dubTimestamps.map((ts) => Math.min(ts, splitPoint)),
      autoDetected: undefined,
    };

    // Right clip segment
    const rightClip: TimelineClip = {
      ...clipToSplit,
      id: `clip_${Date.now()}`,
      filename: rightFilename,
      startTime: splitPoint,
      dubTimestamps: [splitPoint],
      imageFilename: splitImageFilename,
      imageUrl: splitImageUrl,
      autoDetected: undefined,
    };

    setClips((prev) =>
      reindexClipsByCharacter(
        prev.map((c) => (c.id === clipToSplit.id ? leftClip : c)).concat(rightClip),
        characters
      )
    );
    selectOnly(rightClip.id);
  };

  // Automatisch erkannte, noch nicht bearbeitete Zeilen (dürfen bei neuer Erkennung ersetzt werden)
  const isUntouchedAutoClip = (c: TimelineClip) =>
    !!c.autoDetected && !(c.captionDe || '').trim() &&
    (!(c.caption || '').trim() || /^“?Auto-detected voice segment #\d+”?$/.test((c.caption || '').trim()));

  // Zeilenerkennung: mit „Vocals only“-Spur am treffsichersten, sonst Ton des Main Videos
  // (mit Backing-Track zählt dann nur, was über der Musik liegt).
  const runLineDetection = (auto: boolean) => {
    const vocalsBuffer = vocalsMedia?.audioBuffer;
    const scanBuffer = vocalsBuffer || videoMedia?.audioBuffer;
    if (!scanBuffer) {
      showAlert(videoMedia
        ? 'This video has no sound this browser can read. Upload a Vocals-Only track to detect voice lines.'
        : 'Please upload a Main Video or a Vocals-Only track first to detect voice lines.', 'Missing Audio');
      return;
    }
    if (auto && !clips.every(isUntouchedAutoClip)) return;   // eigene Zeilen nie automatisch anfassen
    const backing = !vocalsBuffer ? backingTrackMedia?.audioBuffer : undefined;
    const kept = auto ? clips.filter((c) => !isUntouchedAutoClip(c)) : clips;
    const segments = detectSpeechSegments(scanBuffer, backing).filter(
      (sg) => !kept.some((c) => c.startTime < sg.end && c.endTime > sg.start)
    );

    const charName = characters[0]?.name || 'Voice';
    const cleanChar = charName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const stamp = Date.now();
    const newClips: TimelineClip[] = [];
    segments.forEach((sg, k) => {
      newClips.push({
        id: `clip_auto_${k + 1}_${stamp}`,
        filename: getSmartFilenameForCharacter(charName, [...kept, ...newClips]),
        startTime: sg.start,
        endTime: sg.end,
        dubTimestamps: [sg.start],
        dubCharacters: [charName],
        caption: '',
        imageFilename: `${cleanChar}.png`,
        volume: 1,
        autoDetected: true,
      });
    });

    const source = vocalsBuffer ? 'the vocals track' : backing ? 'the video audio (minus backing track)' : 'the video audio';
    if (newClips.length > 0) {
      setClips(reindexClipsByCharacter([...kept, ...newClips], characters));
      selectOnly(newClips[0].id);
      showAlert(
        `Found ${newClips.length} voice lines in ${source}. Now just type the texts and set the right character for each line.` +
          (auto ? ' (You can turn automatic detection off under “Vocals Only”.)' : ''),
        'Lines detected'
      );
    } else if (!auto) {
      showAlert('No new voice lines found. Try a vocals-only track or a cleaner backing track.', 'Auto-Split Notice');
    }
  };
  const handleAutoSplitSilence = () => runLineDetection(false);

  // Nach dem Hochladen automatisch erkennen — wartet ggf., bis die erste Figur angelegt ist
  useEffect(() => {
    if (!pendingAutoDetect) return;
    if (!autoDetectLines) { setPendingAutoDetect(null); return; }
    const media = pendingAutoDetect.kind === 'vocals' ? vocalsMedia : videoMedia;
    if (media && media !== pendingAutoDetect.prev && !media.audioBuffer) { setPendingAutoDetect(null); return; }   // kein lesbarer Ton: nicht ewig „Waiting“ zeigen
    if (!media?.audioBuffer || media === pendingAutoDetect.prev) return;
    if (pendingAutoDetect.kind === 'video') {
      if (vocalsMedia?.audioBuffer) { setPendingAutoDetect(null); return; }   // Vocals sind genauer
    }
    if (characters.length === 0) return;
    setPendingAutoDetect(null);
    runLineDetection(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoDetect, autoDetectLines, vocalsMedia, videoMedia, characters]);

  // Preview Sliced Clip Audio
  const handlePlayClipAudio = async (clip: TimelineClip) => {
    handleStopClipAudio();
    const run = previewRunRef.current;
    getAudioContext();   // noch im Klick aufwecken (Safari)
    setIsPlaying(false);
    setIsPlayingClipAudio(true);

    // Vorhören genau wie der Export: Vocals-Spur, sonst der importierte Zeilen-Ton, sonst das Video
    const blob = await clipAudioFor(clip, clip.startTime, clip.endTime, { vocals: vocalsMedia, video: videoMedia });
    const sliced = blob ? await decodeAudioFile(blob).catch(() => null) : null;
    if (run !== previewRunRef.current) return;   // inzwischen gestoppt
    if (!sliced) { setIsPlayingClipAudio(false); showAlert('There is no sound for this line. Upload a video with sound or a vocals track.', 'Preview'); return; }

    try {
      const playback = playAudioSegment(sliced, 0, sliced.duration, () => {
        if (run === previewRunRef.current) setIsPlayingClipAudio(false);
      });

      activeAudioPlaybackRef.current = playback;
    } catch (e) {
      console.error('Error playing clip audio segment:', e);
      setIsPlayingClipAudio(false);
    }
  };

  const handleStopClipAudio = () => {
    previewRunRef.current += 1;
    if (activeAudioPlaybackRef.current) {
      activeAudioPlaybackRef.current.stop();
      activeAudioPlaybackRef.current = null;
    }
    setIsPlayingClipAudio(false);
  };

  // Blank Project Reset
  const handleResetBlank = (confirm = true) => {
    const executeReset = () => {
      resetPlayback();
      setSessionProjectLoaded(true);
      setProjectId(`project_${Date.now()}`);
      setPackInfo({
        title: 'New Scene',
        sceneId: 'newscene',
        iconFilename: '_icon.png',
        iconUrl: undefined,
        iconBlob: undefined,
        fillerImageFilename: '_pack_filler_image.png',
        fillerImageUrl: undefined,
        fillerImageBlob: undefined,
        authors: ['Synchronstudio'],
        readme: 'Synchronstudio scene',
        preselectedDubCharacters: [],
      });
      setCharacters([]);
      setClips([]);
      selectOnly();
      setPendingAutoDetect(null);
      setVideoMedia(undefined);
      setBackingTrackMedia(undefined);
      setVocalsMedia(undefined);
      setCurrentTime(0);
      setDuration(0);
      setHasActiveProject(true);
      setView('editor');
    };

    if (!confirm) {
      executeReset();
    } else {
      showConfirm('Start a new blank project? Unsaved changes will be cleared.', executeReset, 'New Project');
    }
  };

  // Import Draft Project
  const handleImportDraft = async (file: File) => {
    setIsLoading(true);
    setLoadingMessage('Importing project draft...');
    try {
      const draft = await importDraftZip(file);
      const newProjectId = `project_${Date.now()}`;
      resetPlayback();
      setSessionProjectLoaded(true);
      setProjectId(newProjectId);
      setPackInfo(draft.packInfo);
      setCharacters(draft.characters || []);
      setClips(draft.clips || []);
      
      // Load video if exists
      if (draft.videoMedia?.file) {
        setVideoMedia(undefined);   // sonst liefen die neuen Zeilen bis zum Dekodieren über dem alten Video
        handleUploadVideo(draft.videoMedia.file, newProjectId);
      } else if (draft.videoMedia) {
        setVideoMedia(draft.videoMedia);
        setDuration(draft.videoMedia.duration || 0);
      } else {
        setVideoMedia(undefined);
        setDuration(0);
      }

      // Load backing track if exists
      if (draft.backingTrackMedia?.file) {
        handleUploadBackingTrack(draft.backingTrackMedia.file, newProjectId);
      } else if (draft.backingTrackMedia) {
        setBackingTrackMedia(draft.backingTrackMedia);
      } else {
        setBackingTrackMedia(undefined);
      }

      setVocalsMedia(undefined);
      setPendingAutoDetect(null);
      selectOnly();
      setCurrentTime(0);

      setMissingVocals(draft.vocalsName || '');
      if (draft.missingFiles && draft.missingFiles.length > 0) {
        setMissingFilesPrompt(draft.missingFiles);
      }
      setView('editor');
    } catch (err: any) {
      console.error(err);
      showAlert(err.message || 'Failed to import draft.', 'Import Error');
    } finally {
      setIsLoading(false);
    }
  };

  const exportAbortControllerRef = useRef<AbortController | null>(null);

  const handleCancelExport = () => {
    if (exportAbortControllerRef.current) {
      exportAbortControllerRef.current.abort();
    }
    // Video-Engine sofort hart beenden — egal in welcher Phase der Export gerade steckt.
    // Vorher lief sie z. B. beim Datei-Übergeben weiter und der Rechner blieb ausgelastet.
    terminateFFmpeg();
    setIsExporting(false);
    setExportProgress(null);
  };

  // Export Modpack ZIP Archive
  // Export-Qualität: „Kompakt“ (720p, klein, empfohlen) oder „Original“ (volle Qualität, größer)
  const [exportChoiceOpen, setExportChoiceOpen] = useState(false);
  const [exportQuality, setExportQuality] = useState<VideoQuality>(() => {
    try { return localStorage.getItem('ss-export-quality') === 'original' ? 'original' : 'compact'; } catch { return 'compact'; }
  });
  const pickExportQuality = (q: VideoQuality) => {
    setExportQuality(q);
    try { localStorage.setItem('ss-export-quality', q); } catch { /* egal */ }
  };
  const mb = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0)} MB`;
  const originalVideoBytes = (videoMedia?.file as Blob | undefined)?.size || 0;
  // Kompakt: 720p bei ~0,9 Mbit/s Bild + 96 kbit/s Ton (Erfahrungswert, je nach Bild etwas mehr/weniger)
  // — bei Quellen mit wenig Datenrate höchstens ~60 % der Originalgröße.
  const compactVideoBytes = Math.round(Math.min(((duration || 0) * (900_000 + 96_000)) / 8, originalVideoBytes ? originalVideoBytes * 0.6 : Infinity));
  const sizeHint = (bytes: number) =>
    bytes > 95 * 1048576 ? '⚠ Too big for the automatic scene import (max ~95 MB)'
    : bytes > 25 * 1048576 ? '⚠ Over 25 MB: GitHub website upload won’t take it — send it another way'
    : bytes > 19.5 * 1048576 ? 'Over 20 MB: loads a bit slower in the game (not via CDN)'
    : 'Loads fast in the game';

  const handleExportZip = () => setExportChoiceOpen(true);

  const runExportZip = async (videoQuality: VideoQuality) => {
    setExportChoiceOpen(false);
    setExportTitle('Packing Scene (.zip)');
    setIsExporting(true);
    setExportProgress({ status: 'Starting export...', percent: 0 });
    const controller = new AbortController();
    exportAbortControllerRef.current = controller;

    try {
      const { archive: zippedBlob, videoFailed, oversize, missingAudioLines, videoBytes, silentLines, unassignedLines, fallbackRole } = await exportSynchronstudioZip(
        packInfo,
        characters,
        clips,
        videoMedia,
        backingTrackMedia,
        (progress) => setExportProgress(progress),
        controller.signal,
        vocalsMedia,
        videoQuality
      );

      // Trigger file download
      const cleanTitle = effectiveSceneId(packInfo);
      const downloadFilename = `${cleanTitle}_synchronstudio.zip`;

      // Kurz vor Schluss abgebrochen? Dann auch nichts mehr herunterladen
      if (controller.signal.aborted) return;
      // Adresse nicht sofort freigeben — sonst startet der Download in Firefox/Safari nicht
      downloadBlob(zippedBlob, downloadFilename);

      const notes: string[] = [];
      if (videoFailed) notes.push('The video could not be encoded in the browser. The ZIP contains the source video and backing track in _source/ — merge them with ffmpeg before adding the scene to the game.');
      const noText = clips.filter((c) => !(c.caption || '').trim() && !(c.captionDe || '').trim()).length;
      if (noText) notes.push(`✏️ ${noText} line(s) have no text yet (they show as “(line N)” in the game).`);
      if (unassignedLines) notes.push(`⚠ ${unassignedLines} line(s) have no character from your roster — they were given to “${fallbackRole}”. Click a character for these lines and export again.`);
      const beyond = videoMedia?.duration ? clips.filter((c) => c.endTime > videoMedia.duration + 0.05).length : 0;
      if (beyond) notes.push(`⚠ ${beyond} line(s) lie behind the end of the video (${videoMedia!.duration.toFixed(1)} s) — the game import refuses such a scene. Move or delete them.`);
      if (cleanTitle.length < 2 || /^(newscene|new_scene|scene|szene|test|untitled)$/.test(cleanTitle)) notes.push(`⚠ The Scene ID is “${cleanTitle}” — the game import refuses such default names. Set your own Scene ID under Config (letters a–z, digits, _).`);
      if (silentLines) notes.push(`⚠ ${silentLines} line(s) are almost silent at their position in the vocals track. Check with “Play Vocals Only” that the vocals match the video (same start, same length) before using this export.`);
      if (videoBytes) notes.push(`Scene video: ${mb(videoBytes)} (${videoQuality === 'original' ? 'original quality' : 'compact'}). ZIP: ${mb(zippedBlob.size)}.`);
      if (oversize) notes.push('The scene video is larger than ~20 MB (CDN limit) — it loads a bit slower in the game. Choose “Compact” for a smaller file.');
      if (missingAudioLines) notes.push(`${missingAudioLines} line(s) have no original audio (no video audio could be decoded for them).`);
      if (notes.length) {
        showAlert(
          <div className="space-y-2">{notes.map((n, i) => <p key={i}>{n}</p>)}</div>,
          'Export notes'
        );
      }
    } catch (err: any) {
      if (err?.message === 'EXPORT_CANCELLED' || controller.signal.aborted) {
        console.log('Modpack export cancelled by user.');
      } else {
        console.error('Failed to export ZIP archive:', err);
        const detail = String(err?.message || err || '').slice(0, 220);
        showAlert(
          detail
            ? `Export failed: ${detail}`
            : 'Failed to generate ZIP archive. Please try again (Chrome/Edge, hard refresh).',
          'Export Error'
        );
      }
    } finally {
      // Nur aufräumen, wenn kein neuerer Export inzwischen läuft
      if (exportAbortControllerRef.current === controller) {
        setIsExporting(false);
        setExportProgress(null);
        exportAbortControllerRef.current = null;
      }
    }
  };

  // Export als Choicer-Voicer-Modpack (Extra)
  const handleExportChoicerPack = async () => {
    setExportTitle('Packing Choicer Voicer Modpack (.zip)');
    setIsExporting(true);
    setExportProgress({ status: 'Starting export...', percent: 0 });
    const controller = new AbortController();
    exportAbortControllerRef.current = controller;

    try {
      const { archive, videoFailed, videoFormat, missingAudioLines, unassignedLines } = await exportChoicerVoicerPack(
        packInfo,
        characters,
        clips,
        videoMedia,
        backingTrackMedia,
        vocalsMedia,
        (progress) => setExportProgress(progress),
        controller.signal
      );
      const cleanTitle = effectiveSceneId(packInfo);
      if (controller.signal.aborted) return;
      downloadBlob(archive, `${cleanTitle}_choicervoicer.zip`);

      const notes: string[] = [];
      const wanted = packInfo.cvVideoFormat || 'ogv';
      if (videoFormat === 'none' && !packInfo.excludeVideo) notes.push(`⚠ The pack contains NO video — it could not be converted to dub_video.${wanted} in the browser. Add a dub_video.mp4 yourself or try again with a better connection.`);
      else if (videoFailed) notes.push(`The video could not be converted to dub_video.${wanted} in the browser — the pack contains the original video as dub_video.mp4 instead.`);
      else if (!packInfo.excludeVideo && videoFormat !== 'none' && videoFormat !== wanted) notes.push(`The video was saved as dub_video.${videoFormat}.`);
      if (unassignedLines) notes.push(`⚠ ${unassignedLines} line(s) have no character from your roster — the game shows them as “Unknown” or under the old name. Click a character for these lines and export again.`);
      if (missingAudioLines) notes.push(`${missingAudioLines} line(s) have no audio (no video or vocals audio could be decoded for them).`);
      if (notes.length) {
        showAlert(
          <div className="space-y-2">{notes.map((n, i) => <p key={i}>{n}</p>)}</div>,
          'Export notes'
        );
      }
    } catch (err: any) {
      if (err?.message === 'EXPORT_CANCELLED' || controller.signal.aborted) {
        console.log('Choicer Voicer export cancelled by user.');
      } else {
        console.error('Failed to export Choicer Voicer pack:', err);
        const detail = String(err?.message || err || '').slice(0, 220);
        showAlert(detail ? `Export failed: ${detail}` : 'Failed to generate the modpack. Please try again.', 'Export Error');
      }
    } finally {
      // Nur aufräumen, wenn kein neuerer Export inzwischen läuft
      if (exportAbortControllerRef.current === controller) {
        setIsExporting(false);
        setExportProgress(null);
        exportAbortControllerRef.current = null;
      }
    }
  };

  return (
    <div className="flex flex-col h-dvh bg-zinc-950 text-zinc-100 font-sans overflow-hidden selection:bg-amber-500/30 selection:text-amber-100">
      {/* Mobile/Tablet Warning Overlay */}
      <div className="lg:hidden fixed inset-0 z-[9999] bg-zinc-950/95 backdrop-blur-sm flex items-center justify-center p-6 text-center">
        <div className="max-w-sm p-6 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl">
          <div className="w-12 h-12 bg-amber-500/10 rounded-full flex items-center justify-center mx-auto mb-4">
            <X className="w-6 h-6 text-amber-500" />
          </div>
          <h2 className="text-xl font-bold text-zinc-100 mb-2">Screen Too Small</h2>
          <p className="text-zinc-400 text-sm">
            The Synchronstudio scene editor needs a wider window. On a tablet, turn it sideways; on a phone, please switch to a computer.
          </p>
        </div>
      </div>

      {/* Header Bar */}
      <Header
        packInfo={packInfo}
        view={view}
        onGoHome={() => {
          if (view !== 'home') { latestSaveRef.current(); setIsPlaying(false); handleStopClipAudio(); setView('home'); return; }
          if (sessionProjectLoaded) { setView('editor'); return; }
          // Noch nichts geöffnet: das gespeicherte Projekt laden statt eines leeren
          const stored = getActiveProjectFromStorage();
          if (stored) handleSelectRecentProject(stored);
          else handleResetBlank(false);
        }}
        onUpdatePackInfo={(info) => setPackInfo((prev) => ({ ...prev, ...info }))}
        onOpenMetadata={() => setIsMetadataOpen(true)}
        onOpenGuidelines={() => setIsGuidelinesOpen(true)}
        onExportZip={handleExportZip}
        onExportChoicerPack={handleExportChoicerPack}
        onExportDraft={handleExportDraft}
        onImportDraft={handleImportDraft}
        onReset={() => handleResetBlank(true)}
        isExporting={isExporting}
        hasVideo={!!videoMedia}
      />

      {view === 'home' ? (
        <div className="flex-1 overflow-y-auto">
          <HomePage
            currentActiveProject={
              !hasActiveProject
                ? null
                : sessionProjectLoaded
                  ? {
                      id: projectId,
                      title: packInfo.title,
                      updatedAt: getSavedProjectsList().find((p) => p.id === projectId)?.updatedAt || 0,   // wann es wirklich geklappt hat, 0 = noch nie
                      packInfo,
                      characters,
                      clips,
                      duration,
                      videoMediaName: videoMedia?.name,
                      backingTrackName: backingTrackMedia?.name,
                    }
                  : getActiveProjectFromStorage()
            }
            onOpenProject={handleSelectRecentProject}
            onCreateNewProject={handleCreateNewProject}
            onDeleteProject={handleDeleteProject}
            onImportZip={handleImportDraft}
          />
        </div>
      ) : (
        /* Main Workspace Layout (3-Column Grid) */
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-3 p-3 min-h-0">
          {/* Left Panel: Media Assets & Character Manager (3 cols) */}
          <div className="lg:col-span-3 flex flex-col gap-3 h-full overflow-y-auto min-h-0 pr-1 custom-scrollbar">
            <UploadPanel
              videoMedia={videoMedia}
              backingTrackMedia={backingTrackMedia}
              vocalsMedia={vocalsMedia}
              onUploadVocals={(f: File) => { setPendingAutoDetect({ kind: 'vocals', prev: vocalsMedia }); handleUploadVocals(f); }}
              autoDetectLines={autoDetectLines}
              onToggleAutoDetectLines={setAutoDetectLines}
              autoDetectWaiting={!!pendingAutoDetect && characters.length === 0}
              onRemoveVocals={handleRemoveVocals}
              packInfo={packInfo}
              onUploadVideo={(f: File) => { setPendingAutoDetect({ kind: 'video', prev: videoMedia }); handleUploadVideo(f); }}
              onUploadBackingTrack={handleUploadBackingTrack}
              onUploadPackIcon={handleUploadPackIcon}
              onUploadFillerImage={handleUploadFillerImage}
              onRemoveVideo={() => {
                setVideoMedia(undefined);
                selectOnly();
                removeMediaFileFromStorage(projectId, 'video');
                setDuration(0);
                setCurrentTime(0);
              }}
              onRemoveBackingTrack={() => { setBackingTrackMedia(undefined); removeMediaFileFromStorage(projectId, 'backingTrack'); }}
              onRemovePackIcon={() =>
                setPackInfo((prev) => ({
                  ...prev,
                  iconUrl: undefined,
                  iconBlob: undefined,
                  hasCustomIcon: false,
                }))
              }
              onRemoveFillerImage={() =>
                setPackInfo((prev) => ({
                  ...prev,
                  fillerImageUrl: undefined,
                  fillerImageBlob: undefined,
                  hasCustomFiller: false,
                }))
              }
            />

            <CharacterManager
              characters={characters}
              preselectedCharacters={packInfo.preselectedDubCharacters}
              activeClipCharacters={selectedClip?.dubCharacters}
              onAddCharacter={handleAddCharacter}
              onUpdateCharacter={handleUpdateCharacter}
              onRemoveCharacter={handleRemoveCharacter}
              onTogglePreselected={handleTogglePreselected}
              onAssignToActiveClip={selectedClipIds.length === 1 ? handleAssignToActiveClip : undefined}
              setIsLoading={setIsLoading}
              setLoadingMessage={setLoadingMessage}
            />
          </div>

          {/* Center Panel: Video Stage Preview & Timeline (6 cols) */}
          <div className="lg:col-span-6 flex flex-col gap-3 h-full overflow-hidden">
            <div className="flex-none bg-[#0a0a0b] border border-zinc-800 rounded-xl overflow-hidden shadow-sm flex flex-col">
              <VideoStage
                videoUrl={videoMedia?.url}
                backingTrackUrl={backingTrackMedia?.url}
                currentTime={currentTime}
                duration={duration}
                isPlaying={isPlaying}
                activeClip={activeClip}
                characters={characters}
                onPlayPause={handlePlayPause}
                onSeek={setCurrentTime}
                isMuted={isMuted}
                onToggleMute={() => setIsMuted((prev) => !prev)}
                isBackingTrackOnly={isBackingTrackOnly && !!backingTrackMedia}
                onToggleBackingTrackOnly={() => { setIsVocalsOnly(false); setIsBackingTrackOnly((prev) => !prev); }}
                vocalsUrl={vocalsMedia?.url}
                isVocalsOnly={isVocalsOnly && !!vocalsMedia}
                onToggleVocalsOnly={() => { setIsBackingTrackOnly(false); setIsVocalsOnly((prev) => !prev); }}
                captionOffset={packInfo.captionOffset}
                captionAlign={packInfo.captionAlign}
                onCaptionOffsetChange={(offset, align) => {
                  setPackInfo(prev => ({ ...prev, captionOffset: offset, captionAlign: align }));
                }}
                onEnded={() => setIsPlaying(false)}
              />
            </div>

            <div className="flex-1 min-h-0 flex flex-col">
              <TimelineEditor
                duration={duration}
                currentTime={currentTime}
                clips={clips}
                selectedClipId={selectedClipId}
                selectedClipIds={selectedClipIds}
                characters={characters}
                waveformPeaks={videoMedia?.waveformPeaks}
                disableDubTimestamps={packInfo.disableDubTimestamps || false}
                onSeek={setCurrentTime}
                onSelectClip={handleSelectClip}
                onUpdateClip={handleUpdateClip}
                onSplitAtPlayhead={handleSplitAtPlayhead}
                onDeleteClip={handleDeleteClip}
                onDuplicateClip={handleDuplicateClip}
                onAddClipAtPlayhead={handleAddClipAtPlayhead}
                onAutoSplitSilence={handleAutoSplitSilence}
                onClipDragEnd={handleClipDragEnd}
                hasVideo={!!videoMedia}
                isPlaying={isPlaying}
              />
            </div>
          </div>

          {/* Right Panel: Selected Clip Inspector (3 cols) */}
          <div className="lg:col-span-3 flex flex-col h-full overflow-hidden min-h-0">
            <ClipInspector
              selectedClip={selectedClip}
              selectedClipIds={selectedClipIds}
              characters={characters}
              allClips={clips}
              currentTime={currentTime}
              hasVideo={!!videoMedia}
              disableDubTimestamps={packInfo.disableDubTimestamps || false}
              onToggleDisableDubTimestamps={() =>
                setPackInfo((prev) => ({
                  ...prev,
                  disableDubTimestamps: !prev.disableDubTimestamps,
                }))
              }
              onUpdateClip={handleUpdateClip}
              onDeleteClip={handleDeleteClip}
              onDeleteClips={handleDeleteClips}
              onPlayClipAudio={handlePlayClipAudio}
              isPlayingClipAudio={isPlayingClipAudio}
              onStopClipAudio={handleStopClipAudio}
              onSplitAtPlayhead={handleSplitAtPlayhead}
              onAddClipAtPlayhead={handleAddClipAtPlayhead}
            />
          </div>
        </div>
      )}

      {/* Modals */}
      <PackMetadataModal
        isOpen={isMetadataOpen}
        packInfo={packInfo}
        characters={characters}
        onClose={() => setIsMetadataOpen(false)}
        onSave={(updated) => setPackInfo(updated)}
      />

      <GuidelinesModal
        isOpen={isGuidelinesOpen}
        onClose={() => setIsGuidelinesOpen(false)}
      />

      {missingFilesPrompt.length > 0 && (
        <div className="fixed inset-0 z-[60] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-amber-900/50 rounded-xl p-6 max-w-md w-full shadow-2xl space-y-4 relative overflow-hidden">
            <h3 className="text-lg font-bold text-amber-400">Upload Project Files</h3>
            <p className="text-sm text-zinc-300">
              Please upload the media files used in this project to continue. Web browsers cannot read files from your computer automatically for security reasons.
            </p>
            <p className="text-sm text-zinc-300 font-bold">
              Please upload these files here:
            </p>
            <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3 max-h-[250px] overflow-y-auto">
              <ul className="space-y-2">
                {missingFilesPrompt.map((f, i) => {
                  const isVocals = !!missingVocals && f === missingVocals;
                  const isPicture = /\.(png|jpe?g|webp|gif)$/i.test(f);   // „video_screenshot.png“ ist ein Bild
                  const isVideo = !isPicture && !isVocals && (/\.(mp4|m4v|ogv|webm|mov)$/i.test(f) || f.toLowerCase().includes('video'));
                  const isAudio = isVocals || !isPicture && !isVideo && (/\.(wav|mp3|ogg|m4a)$/i.test(f) || f.toLowerCase().includes('track') || f.toLowerCase().includes('bgm'));
                  
                  // Display names mapped cleanly
                  let displayName = isVocals ? `${f} (Vocals Only)` : f;
                  if (f === 'dub_video.ogv' || (isVideo && f.startsWith('dub_video'))) {
                    displayName = 'dub_video.mp4 (Main Video)';
                  } else if (f === '_backing_track.wav' || (isAudio && f.startsWith('_backing_track'))) {
                    displayName = '_backing_track.wav (Backing Track)';
                  }

                  // Strict, workable accept criteria
                  let acceptTypes = '';
                  let requiredLabel = '';
                  if (isVideo) {
                    acceptTypes = '.mp4,.m4v,.mov,.webm,video/mp4,video/quicktime,video/webm';
                    requiredLabel = '.mp4, .mov or .webm video';
                  } else if (isAudio) {
                    acceptTypes = '.wav,.mp3,.ogg,.m4a,audio/wav,audio/mpeg,audio/ogg,audio/mp4';
                    requiredLabel = '.wav, .mp3, .ogg, or .m4a audio';
                  } else {
                    acceptTypes = '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp';
                    requiredLabel = '.png, .jpg, or .webp image';
                  }

                  return (
                    <li key={i} className="flex items-center justify-between gap-3 text-xs font-mono text-zinc-400 bg-zinc-900/50 p-2.5 rounded border border-zinc-800">
                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="truncate text-zinc-200 font-semibold">{displayName}</span>
                        <span className="text-[10px] text-zinc-500 font-sans mt-0.5">
                          Allowed: {requiredLabel}
                        </span>
                      </div>
                      <label className="shrink-0 px-2.5 py-1.5 bg-amber-600 hover:bg-amber-500 text-amber-950 font-bold rounded cursor-pointer transition-colors text-[10px] select-none">
                        Upload
                        <input
                          type="file"
                          className="hidden"
                          accept={acceptTypes}
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            e.target.value = '';   // dieselbe Datei erneut wählbar
                            if (!file) return;
                            if (!isVideo && !isAudio && !(await isReadablePicture(file))) return;   // unlesbar: der Eintrag bleibt stehen

                            if (isVideo) {
                              setPendingAutoDetect({ kind: 'video', prev: videoMedia });
                              handleUploadVideo(file);
                            } else if (isAudio) {
                              (isVocals ? handleUploadVocals : handleUploadBackingTrack)(file);
                            } else {
                              // It could be a pack image
                              if (f === packInfo.iconFilename || f === packInfo.iconPath || f === '_icon.png' || f === 'icon.png') {
                                const ext = file.name.split('.').pop() || 'png';
                                const cleanExt = ext.toLowerCase() === 'jpeg' ? 'jpg' : ext.toLowerCase();
                                const standardName = `_icon.${cleanExt}`;
                                setPackInfo(prev => ({
                                  ...prev,
                                  iconFile: file,
                                  iconFilename: standardName,
                                  iconUrl: URL.createObjectURL(file),
                                  hasCustomIcon: true
                                }));
                              } else if (f === packInfo.fillerImageFilename || f === packInfo.fillerImagePath || f === '_pack_filler_image.png') {
                                const ext = file.name.split('.').pop() || 'png';
                                const cleanExt = ext.toLowerCase() === 'jpeg' ? 'jpg' : ext.toLowerCase();
                                const standardName = `_pack_filler_image.${cleanExt}`;
                                setPackInfo(prev => ({
                                  ...prev,
                                  fillerImageFile: file,
                                  fillerImageFilename: standardName,
                                  fillerImageUrl: URL.createObjectURL(file),
                                  hasCustomFiller: true
                                }));
                              } else {
                                const char = characters.find(c => 
                                  (c.avatarFile?.name || c.originalFilename || c.avatarFilename) === f ||
                                  c.avatarFilename?.split(/[/\\]/).pop() === f ||
                                  c.originalFilename === f
                                );
                                if (char) {
                                  const safeName = char.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
                                  const ext = file.name.split('.').pop() || 'png';
                                  const updatedChar = { 
                                    ...char, 
                                    avatarFile: file, 
                                    originalFilename: file.name, 
                                    avatarFilename: `${safeName}_avatar.${ext}`,
                                    avatarUrl: URL.createObjectURL(file) 
                                  };
                                  handleUpdateCharacter(char.id, updatedChar, char.name);
                                }

                                const matchingClips = clips.filter(c => 
                                  (c.originalImageFilename || c.imageFilename) === f ||
                                  c.imageFilename?.split(/[/\\]/).pop() === f
                                );
                                if (matchingClips.length > 0) {
                                  const objUrl = URL.createObjectURL(file);
                                  matchingClips.forEach(c => {
                                    handleUpdateClip(c.id, {
                                      imageUrl: objUrl,
                                      imageFilename: file.name,
                                      originalImageFilename: file.name,
                                    });
                                  });
                                }
                              }
                            }

                            setMissingFilesPrompt(prev => prev.filter(fileItem => fileItem !== f));
                          }}
                        />
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
            <div className="pt-2 flex justify-end items-center">
              <button
                onClick={() => {
                  setMissingFilesPrompt([]);
                  if (videoMedia && !videoMedia.url) setVideoMedia(undefined);
                  if (backingTrackMedia && !backingTrackMedia.url) setBackingTrackMedia(undefined);
                }}
                className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-amber-950 font-bold rounded-lg transition-colors cursor-pointer text-sm"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Export Progress Overlay */}
      {isExporting && exportProgress && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-6 max-w-sm w-full text-center space-y-4 shadow-2xl">
            <div className="w-12 h-12 border-4 border-amber-400 border-t-transparent rounded-full animate-spin mx-auto" />
            <div>
              <h3 className="font-bold text-zinc-100 text-sm">{exportTitle}</h3>
              <p className="text-xs text-amber-300 font-mono mt-1 min-h-[1.25rem] truncate px-2">{exportProgress.status}</p>
            </div>
            <div className="space-y-1.5">
              <div className="w-full bg-zinc-800 h-2.5 rounded-full overflow-hidden border border-zinc-700/50 relative">
                <div
                  className="bg-gradient-to-r from-amber-600 via-amber-500 to-amber-600 bg-[length:200%_100%] animate-shimmer h-full transition-all duration-300 rounded-full"
                  style={{ width: `${Math.min(100, Math.max(0, exportProgress.percent))}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400 px-0.5">
                <span>Progress</span>
                <span className="text-amber-400 font-bold">{Math.min(100, Math.max(0, exportProgress.percent))}%</span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleCancelExport}
              className="w-full py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded-lg text-xs font-semibold border border-zinc-700/60 transition-colors cursor-pointer flex items-center justify-center gap-1.5 mt-2"
            >
              <X className="w-3.5 h-3.5" />
              <span>Cancel Export</span>
            </button>
          </div>
        </div>
      )}

      {/* Custom Message Modal */}
      {exportChoiceOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" onClick={() => setExportChoiceOpen(false)}>
          <div className="bg-[#121214] border border-zinc-800 rounded-xl p-5 max-w-md w-full space-y-3" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-xs font-bold text-amber-400 uppercase tracking-wide">Export scene — video quality</h3>
            {([
              ['compact', 'Compact (recommended)', '720p, smaller file — loads fast for all players', compactVideoBytes ? (originalVideoBytes ? Math.min(compactVideoBytes, originalVideoBytes) : compactVideoBytes) : 0],
              ['original', 'Original quality', 'Picture kept as it is (H.264 copied 1:1, otherwise high-quality re-encode) — bigger file, often faster export', originalVideoBytes],
            ] as [VideoQuality, string, string, number][]).map(([q, label, desc, bytes]) => (
              <label key={q} className={`block rounded-lg border p-3 cursor-pointer ${exportQuality === q ? 'border-amber-500/60 bg-amber-500/10' : 'border-zinc-800 hover:border-zinc-700'}`}>
                <div className="flex items-center gap-2">
                  <input type="radio" name="export-quality" checked={exportQuality === q} onChange={() => pickExportQuality(q)} />
                  <span className="text-sm font-bold text-zinc-100">{label}</span>
                  <span className="ml-auto text-xs font-bold text-amber-300">{bytes ? `≈ ${mb(bytes)}` : '—'}</span>
                </div>
                <p className="text-[11px] text-zinc-400 mt-1">{desc}</p>
                {bytes > 0 && <p className="text-[11px] text-zinc-500 mt-0.5">{sizeHint(bytes)}</p>}
              </label>
            ))}
            {originalVideoBytes > 0 && compactVideoBytes > 0 && (
              <p className="text-[11px] text-zinc-400">Difference: about {mb(Math.abs(originalVideoBytes - Math.min(compactVideoBytes, originalVideoBytes)))}.</p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button className="px-3 py-1.5 rounded-lg border border-zinc-700 text-zinc-300 text-xs" onClick={() => setExportChoiceOpen(false)}>Cancel</button>
              <button className="px-3 py-1.5 rounded-lg bg-amber-500 text-black font-bold text-xs" onClick={() => runExportZip(exportQuality)}>Export</button>
            </div>
          </div>
        </div>
      )}

      {customModal.isOpen && (   // über „Upload Project Files“ (z-60), sonst blieb die Meldung dahinter
        <div className="fixed inset-0 z-[70] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl w-full max-w-md overflow-hidden shadow-2xl">
            <div className="bg-zinc-950 px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
              <h3 className="text-xs font-bold text-amber-400 uppercase tracking-wide">{customModal.title}</h3>
              <button
                onClick={() => setCustomModal(prev => ({ ...prev, isOpen: false }))}
                className="text-zinc-400 hover:text-zinc-200 p-1 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-4">
              <div className="text-zinc-200 text-xs leading-relaxed">{customModal.message}</div>
              <div className="flex justify-end gap-2 pt-2 border-t border-zinc-800/80">
                {customModal.type === 'confirm' && (
                  <button
                    onClick={() => setCustomModal(prev => ({ ...prev, isOpen: false }))}
                    className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-medium transition-colors text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
                <button
                  onClick={() => {
                    if (customModal.type === 'confirm' && customModal.onConfirm) {
                      customModal.onConfirm();
                    }
                    setCustomModal(prev => ({ ...prev, isOpen: false }));
                  }}
                  className="px-4 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 font-bold transition-colors text-xs cursor-pointer"
                >
                  OK
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Loading Spinner Overlay */}
      {isLoading && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex flex-col items-center justify-center gap-3">
          <div className="w-8 h-8 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-xs font-medium text-amber-200">{loadingMessage}</p>
        </div>
      )}
    </div>
  );
}
