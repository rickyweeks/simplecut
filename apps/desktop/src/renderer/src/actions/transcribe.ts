import { create } from 'zustand';
import {
  addCaptions,
  captionStyleOf,
  captionsTrack,
  parseSrt,
  splitLongCaptions,
  spokenMediaIds,
  subtitlesForTimeline,
  timelineDuration,
  transcriptPaths,
  updateTrack,
  type Caption,
  type Id,
  type MediaItem,
  type SpeechModelId,
} from '@simplecut/core';
import { api } from '../lib/api';
import { getDoc, getTimeline, useProject } from '../state/project';
import { useUi } from '../state/ui';
import { useCaptionJob } from './captions';
import { flushLiveEdit } from './edit';

/**
 * Transcribe and subtitles.
 *
 * Transcribe (Media bin) listens to whole media files and saves `<name>.srt` and
 * `<name>.transcript.txt` next to each. "Turn on subtitles" reads those .srt files and lays
 * them on the captions track, lined up with the edit (the core's subtitlesForTimeline); after
 * more editing, Re-sync does it again. The captions track's eye (hidden flag) is the on/off.
 */

const errText = (e: unknown) => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e));
const toast = (text: string, kind?: 'info' | 'error') => useUi.getState().toast(text, kind);

// ---------------------------------------------------------------------------
// Which media files have a transcript (the CC badge in the Media bin)
// ---------------------------------------------------------------------------

export const useTranscripts = create<{ has: Record<string, boolean> }>(() => ({ has: {} }));

/** Checks for `<name>.srt` beside each file (cheap: one stat each). */
export async function refreshTranscripts(mediaPaths: string[]): Promise<void> {
  const paths = [...new Set(mediaPaths)];
  if (!paths.length) return;
  const exists = await api.project.exists(paths.map((p) => transcriptPaths(p).srt));
  const has = { ...useTranscripts.getState().has };
  paths.forEach((p, i) => (has[p] = !!exists[i]));
  useTranscripts.setState({ has });
}

// ---------------------------------------------------------------------------
// The Transcribe dialog
// ---------------------------------------------------------------------------

export type FileState = 'waiting' | 'audio' | 'transcribe' | 'done' | 'empty' | 'error' | 'cancelled';

export interface FileJob {
  mediaId: Id;
  name: string;
  path: string;
  durationSec: number;
  /** A transcript was already there (Transcribe replaces it). */
  existed: boolean;
  state: FileState;
  fraction: number | null;
  message: string | null;
  srtPath?: string;
  txtPath?: string;
  lines?: number;
}

export type TranscribeStage = 'checking' | 'needsModel' | 'downloading' | 'ready' | 'working' | 'done' | 'error';

interface TranscribeJob {
  stage: TranscribeStage;
  files: FileJob[];
  /** Model download progress. */
  fraction: number | null;
  message: string | null;
  modelBytes: number;
}

export const useTranscribeJob = create<TranscribeJob>(() => ({ stage: 'checking', files: [], fraction: null, message: null, modelBytes: 0 }));
const set = (p: Partial<TranscribeJob>) => useTranscribeJob.setState(p);
const updateFile = (i: number, patch: Partial<FileJob>) => set({ files: useTranscribeJob.getState().files.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
const isBusy = () => ['downloading', 'working'].includes(useTranscribeJob.getState().stage);
const chosenModel = () => useUi.getState().prefs.speechModel;

let active = -1;
let unsubscribe: (() => void) | null = null;
function listen(): void {
  unsubscribe ??= api.captions.onProgress((p) => {
    const s = useTranscribeJob.getState();
    if (s.stage === 'downloading' && p.stage === 'download') set({ fraction: p.fraction });
    else if (s.stage === 'working' && active >= 0 && p.stage !== 'download') updateFile(active, { state: p.stage, fraction: p.fraction });
  });
}

/** Opens the Transcribe dialog for media files (those without sound are left out). */
export async function openTranscribe(mediaIds: Id[]): Promise<void> {
  listen();
  const ui = useUi.getState();
  if (isBusy()) return ui.set({ dialog: 'transcribe' });
  const media = getDoc().media;
  const items = mediaIds.map((id) => media[id]).filter((m): m is MediaItem => !!m && !m.derived && m.hasAudio);
  if (!items.length) return toast('Pick a video or audio file with sound to transcribe.');
  const exists = await api.project.exists(items.map((m) => transcriptPaths(m.path).srt));
  set({
    stage: 'checking',
    fraction: null,
    message: null,
    files: items.map((m, i) => ({ mediaId: m.id, name: m.name, path: m.path, durationSec: m.durationSec, existed: !!exists[i], state: 'waiting', fraction: null, message: null })),
  });
  ui.set({ dialog: 'transcribe' });
  await checkModel();
}

async function checkModel(): Promise<void> {
  set({ stage: 'checking', message: null });
  const s = await api.captions.modelStatus(chosenModel());
  set({ stage: s.ready ? 'ready' : 'needsModel', modelBytes: s.sizeBytes });
}

/** Standard or High accuracy (the same remembered choice as auto captions). */
export function setTranscribeModel(model: SpeechModelId): void {
  useUi.getState().setPrefs({ speechModel: model });
  if (!isBusy()) void checkModel();
}

export async function downloadTranscribeModel(): Promise<void> {
  set({ stage: 'downloading', fraction: 0, message: null });
  try {
    await api.captions.downloadModel(chosenModel());
    set({ stage: 'ready', fraction: null });
  } catch (e) {
    const msg = errText(e);
    set({ stage: msg === 'Cancelled' ? 'needsModel' : 'error', fraction: null, message: msg === 'Cancelled' ? null : msg });
  }
}

export function cancelTranscribe(): void {
  void api.captions.cancel();
}

/** Transcribes the dialog's files one after another; a file that fails doesn't stop the rest. */
export async function startTranscribe(): Promise<void> {
  const model = chosenModel();
  const files = useTranscribeJob.getState().files;
  set({ stage: 'working', message: null, files: files.map((f) => ({ ...f, state: 'waiting', fraction: null, message: null })) });
  let cancelled = false;
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    if (cancelled) {
      updateFile(i, { state: 'cancelled' });
      continue;
    }
    active = i;
    updateFile(i, { state: 'audio', fraction: 0 });
    try {
      const r = await api.captions.transcribeFile({ path: f.path, durationSec: f.durationSec, model });
      updateFile(i, r.captions ? { state: 'done', fraction: null, srtPath: r.srtPath, txtPath: r.txtPath, lines: r.captions, existed: true } : { state: 'empty', fraction: null });
    } catch (e) {
      const msg = errText(e);
      if (msg === 'Cancelled') cancelled = true;
      updateFile(i, msg === 'Cancelled' ? { state: 'cancelled', fraction: null } : { state: 'error', fraction: null, message: msg });
    }
  }
  active = -1;
  await refreshTranscripts(files.map((f) => f.path));
  const done = useTranscribeJob.getState().files.some((f) => f.state === 'done' || f.state === 'empty' || f.state === 'error');
  set({ stage: done ? 'done' : 'ready' });
}

// ---------------------------------------------------------------------------
// Subtitles from transcripts
// ---------------------------------------------------------------------------

function nameList(names: string[]): string {
  const shown = names.slice(0, 5).map((n) => `• ${n}`);
  if (names.length > 5) shown.push(`…and ${names.length - 5} more`);
  return shown.join('\n');
}

/**
 * Lays each heard file's transcript on the captions track, lined up with the edit as it is now
 * (replacing what's there). Offers to transcribe files that have no transcript yet.
 */
export async function turnOnSubtitles(): Promise<void> {
  flushLiveEdit();
  const doc = getDoc();
  const ids = spokenMediaIds(doc.timeline).filter((id) => doc.media[id] && !doc.media[id]!.derived);
  if (!ids.length) return toast('Put clips with sound on the timeline first. Subtitles follow what you hear.');
  const srtPaths = ids.map((id) => transcriptPaths(doc.media[id]!.path).srt);
  const exists = await api.project.exists(srtPaths);
  const missing = ids.filter((_, i) => !exists[i]);
  if (missing.length) {
    const none = missing.length === ids.length;
    const r = await api.dialogs.confirm({
      message: none ? 'Nothing on your timeline has been transcribed yet.' : `${missing.length} of the ${ids.length} files on your timeline have no transcript yet.`,
      detail: `${nameList(missing.map((id) => doc.media[id]!.name))}\n\nSubtitles come from each file's transcript. Transcribe ${missing.length === 1 ? 'it' : 'them'} now?`,
      buttons: none ? ['Transcribe', 'Cancel'] : ['Transcribe them first', 'Turn on without them', 'Cancel'],
      defaultId: 0,
      cancelId: none ? 1 : 2,
    });
    if (r === 0) return openTranscribe(missing);
    if (none || r !== 1) return;
  }

  const byMedia: Record<Id, Caption[]> = {};
  const unreadable: string[] = [];
  await Promise.all(
    ids.map(async (id, i) => {
      if (!exists[i]) return;
      try {
        byMedia[id] = splitLongCaptions(parseSrt(await api.project.read(srtPaths[i]!)));
      } catch {
        unreadable.push(doc.media[id]!.name);
      }
    }),
  );
  if (unreadable.length) toast(`Couldn't read the transcript of ${unreadable.join(', ')}.`, 'error');

  const tl = getTimeline();
  const subs = subtitlesForTimeline(tl, byMedia);
  if (!subs.length) return toast('No words were said in the parts of the clips you used.');
  const style = captionStyleOf(tl) ?? useCaptionJob.getState().styleId;
  const placed = addCaptions(tl, subs, style, { start: 0, end: timelineDuration(tl) });
  const track = captionsTrack(placed.timeline)!;
  const next = track.hidden ? updateTrack(placed.timeline, track.id, { hidden: false }) : placed.timeline;
  useProject.getState().commitTimeline(captionsTrack(tl) ? 'Re-sync subtitles' : 'Turn on subtitles', next);
  void refreshTranscripts(ids.map((id) => doc.media[id]!.path));
  toast(`Subtitles on: ${placed.count} lines, lined up with your edit. After more editing, press Re-sync.`);
}

/** Shows or hides the captions track (subtitles on/off) without changing the captions. */
export function setSubtitlesVisible(on: boolean): void {
  const tl = getTimeline();
  const track = captionsTrack(tl);
  if (!track) return;
  useProject.getState().commitTimeline(on ? 'Show subtitles' : 'Hide subtitles', updateTrack(tl, track.id, { hidden: !on }));
}
