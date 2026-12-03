import { dirname, joinPath, stem } from '../project/paths';
import { audioTracks, clipSpeed, clipsOnTrack, isTrackAudible, sourceSpan } from '../timeline/query';
import type { Id, Range, Timeline } from '../types';
import { DEFAULT_GROUPING, captionsTrack, groupWords, type Caption, type CaptionWord, type GroupOptions } from './captions';

/**
 * Transcripts of media files and subtitles from them.
 *
 * A file is transcribed once (Media bin → Transcribe): SimpleCut saves `<name>.srt` and
 * `<name>.transcript.txt` next to it, with times in seconds into the file. "Turn on subtitles"
 * reads those .srt files (so fixes made to them in any text editor are kept) and lines each
 * one up with the edit: every audible clip of a transcribed file shows the subtitles for the
 * part of the file it plays, at the clip's place and speed on the timeline.
 */

// ---------------------------------------------------------------------------
// .srt
// ---------------------------------------------------------------------------

/** 00:01:02,345 */
export function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** Captions as SubRip text (Windows line endings, numbered from 1). */
export function srtFromCaptions(captions: Caption[]): string {
  const lines: string[] = [];
  let n = 0;
  for (const c of captions) {
    const text = c.text.trim();
    if (!text) continue;
    lines.push(String(++n), `${srtTime(c.start)} --> ${srtTime(c.end)}`, text, '');
  }
  return lines.join('\r\n');
}

const TIME = String.raw`(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})`;
const CUE_TIMING = new RegExp(`^\\s*${TIME}\\s*-->\\s*${TIME}`);

const toSec = (h: string | undefined, m: string, s: string, frac: string) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(`0.${frac}`);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Cue text without formatting: <i>…</i>, <font …>, {\an8} and the like go; lines join with spaces. */
function cleanCueText(lines: string[]): string {
  return lines
    .join(' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => ENTITIES[e] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reads a SubRip (.srt) file into captions (seconds), sorted by time. Forgiving about what
 * real files contain: a byte-order mark, Unix or Windows line endings, missing cue numbers,
 * "." instead of ",", formatting tags. Cues with no text or no length are skipped.
 */
export function parseSrt(text: string): Caption[] {
  const out: Caption[] = [];
  const lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = CUE_TIMING.exec(lines[i]!);
    if (!m) continue;
    const start = toSec(m[1], m[2]!, m[3]!, m[4]!);
    const end = toSec(m[5], m[6]!, m[7]!, m[8]!);
    const body: string[] = [];
    // The text runs to a blank line (or to the next cue's timing, for files missing blank lines).
    while (i + 1 < lines.length && lines[i + 1]!.trim() !== '' && !CUE_TIMING.exec(lines[i + 1]!)) {
      // A bare number right before the next cue's timing is that cue's number, not text.
      if (/^\s*\d+\s*$/.test(lines[i + 1]!) && i + 2 < lines.length && CUE_TIMING.exec(lines[i + 2]!)) break;
      body.push(lines[++i]!);
    }
    const t = cleanCueText(body);
    if (t && end > start) out.push({ text: t, start, end });
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Splits captions that are too long to read on screen (other tools write whole sentences per
 * cue) into caption-sized pieces with SimpleCut's usual grouping. The time of each piece is
 * shared out by its share of the letters. Captions that already fit are left as they are, and
 * pieces never borrow words from a neighbouring caption.
 */
export function splitLongCaptions(captions: Caption[], opts: GroupOptions = DEFAULT_GROUPING): Caption[] {
  const out: Caption[] = [];
  for (const c of captions) {
    const tooLong = c.text.length > opts.maxChars || c.end - c.start > opts.maxSec * 1.5;
    const words = c.text.split(/\s+/).filter(Boolean);
    if (!tooLong || words.length < 2) {
      out.push(c);
      continue;
    }
    const letters = words.reduce((n, w) => n + w.length + 1, 0);
    const span = c.end - c.start;
    let at = 0;
    const timed: CaptionWord[] = words.map((w) => {
      const start = c.start + (at / letters) * span;
      at += w.length + 1;
      return { text: w, start, end: c.start + (at / letters) * span };
    });
    // No pause or minimum-time rules inside one cue: its words are evenly spread by design.
    for (const piece of groupWords(timed, { ...opts, pauseSec: Number.POSITIVE_INFINITY })) {
      out.push({ text: piece.text, start: piece.start, end: Math.min(piece.end, c.end) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files next to the media
// ---------------------------------------------------------------------------

/** Where a file's transcript lives: `<name>.srt` and `<name>.transcript.txt` beside it. */
export function transcriptPaths(mediaPath: string): { srt: string; txt: string } {
  const dir = dirname(mediaPath);
  const name = stem(mediaPath);
  return { srt: joinPath(dir, `${name}.srt`), txt: joinPath(dir, `${name}.transcript.txt`) };
}

/** The two files saved for a transcribed media file, from whisper's timed words. */
export function transcriptFiles(words: CaptionWord[], opts: GroupOptions = DEFAULT_GROUPING): { captions: Caption[]; srt: string; txt: string } {
  const captions = groupWords(words, opts);
  return { captions, srt: srtFromCaptions(captions), txt: transcriptText(captions) };
}

// ---------------------------------------------------------------------------
// Readable transcript
// ---------------------------------------------------------------------------

export interface TranscriptOptions {
  /** A pause this long (after a sentence ends) starts a new paragraph. */
  pauseSec: number;
  /** A paragraph this long ends at the next sentence end. */
  paragraphChars: number;
}

export const DEFAULT_TRANSCRIPT: TranscriptOptions = { pauseSec: 2, paragraphChars: 700 };

/** Captions as plain text in paragraphs, broken at long pauses and at sentence ends in long paragraphs. */
export function transcriptText(captions: Caption[], opts: TranscriptOptions = DEFAULT_TRANSCRIPT): string {
  const paragraphs: string[] = [];
  let cur: string[] = [];
  let length = 0;
  let lastEnd: number | null = null;
  for (const c of captions) {
    const text = c.text.trim();
    if (!text) continue;
    if (cur.length) {
      const endsSentence = /[.!?]["')\]]?$/.test(cur[cur.length - 1]!);
      const paused = lastEnd != null && c.start - lastEnd >= opts.pauseSec;
      if (endsSentence && (paused || length >= opts.paragraphChars)) {
        paragraphs.push(cur.join(' '));
        cur = [];
        length = 0;
      }
    }
    cur.push(text);
    length += text.length + 1;
    lastEnd = c.end;
  }
  if (cur.length) paragraphs.push(cur.join(' '));
  return paragraphs.length ? `${paragraphs.join('\r\n\r\n')}\r\n` : '';
}

/** The captions track as SubRip (.srt), relative to `range.start` (e.g. the export In point). */
export function captionsToSrt(tl: Timeline, range?: Range): string {
  return srtFromCaptions(timelineCaptions(tl, range));
}

/** The captions track as captions in seconds, relative to `range.start` (clipped to the range). */
export function timelineCaptions(tl: Timeline, range?: Range): Caption[] {
  const track = captionsTrack(tl);
  if (!track) return [];
  const fps = tl.settings.fps;
  const from = range?.start ?? 0;
  const to = range?.end ?? Number.POSITIVE_INFINITY;
  const out: Caption[] = [];
  for (const c of clipsOnTrack(tl, track.id)) {
    if (!c.text?.content.trim() || c.start + c.duration <= from || c.start >= to) continue;
    out.push({ text: c.text.content.trim(), start: (Math.max(c.start, from) - from) / fps, end: (Math.min(c.start + c.duration, to) - from) / fps });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lining transcripts up with the edit
// ---------------------------------------------------------------------------

/**
 * The media files whose words are heard on the timeline: what audible audio clips play
 * (music tracks are skipped, like auto captions do). In timeline order of first use.
 */
export function spokenMediaIds(tl: Timeline): Id[] {
  const first = new Map<Id, number>();
  for (const track of audioTracks(tl)) {
    if (track.music || !isTrackAudible(tl, track)) continue;
    for (const c of clipsOnTrack(tl, track.id)) {
      if (!c.mediaId) continue;
      first.set(c.mediaId, Math.min(first.get(c.mediaId) ?? Number.POSITIVE_INFINITY, c.start));
    }
  }
  return [...first.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/** A cut-off line still shows when at least this share of it is heard… */
const KEEP_SHARE = 0.5;
/** …or at least this long (so a line split by a jump cut shows on both sides). */
const KEEP_SEC = 0.8;
/** Pieces of the same line this close on the timeline join into one caption. */
const JOIN_SEC = 0.1;

/**
 * Subtitles for the timeline from transcripts of whole media files (`byMedia`: captions in
 * seconds into each file; split long ones first with splitLongCaptions). Each audible clip of a
 * transcribed file shows the lines for the part of the file it plays, moved to where the clip
 * sits and scaled by its speed. A line cut by a clip's edge shows (clipped to the clip) when at
 * least half of it, or 0.8 s, is heard, so a stray half-word doesn't flash up. Pieces of one line
 * that end up side by side (a jump cut through it, or the same audio on two tracks at once)
 * become one caption. Returns timeline seconds, sorted.
 */
export function subtitlesForTimeline(tl: Timeline, byMedia: Record<Id, Caption[]>): Caption[] {
  const fps = tl.settings.fps;
  const pieces: (Caption & { key: string })[] = [];
  for (const track of audioTracks(tl)) {
    if (track.music || !isTrackAudible(tl, track)) continue;
    for (const c of clipsOnTrack(tl, track.id)) {
      const lines = byMedia[c.mediaId];
      if (!lines?.length) continue;
      const speed = clipSpeed(c);
      const srcStart = c.sourceIn / fps;
      const srcEnd = (c.sourceIn + sourceSpan(c, c.duration)) / fps;
      const at = c.start / fps;
      const clipEndSec = (c.start + c.duration) / fps;
      lines.forEach((l, i) => {
        const a = Math.max(l.start, srcStart);
        const b = Math.min(l.end, srcEnd);
        const heard = b - a;
        if (heard <= 0 || heard < Math.min(KEEP_SHARE * (l.end - l.start), KEEP_SEC) - 1e-9) return;
        const start = at + (a - srcStart) / speed;
        const end = Math.min(clipEndSec, at + (b - srcStart) / speed);
        if (end > start) pieces.push({ key: `${c.mediaId}#${i}`, text: l.text, start, end });
      });
    }
  }
  pieces.sort((x, y) => x.start - y.start || x.end - y.end);
  const out: Caption[] = [];
  const lastOf = new Map<string, Caption>();
  for (const p of pieces) {
    const prev = lastOf.get(p.key);
    if (prev && p.start <= prev.end + JOIN_SEC) {
      prev.end = Math.max(prev.end, p.end);
      continue;
    }
    const caption = { text: p.text, start: p.start, end: p.end };
    out.push(caption);
    lastOf.set(p.key, caption);
  }
  return out;
}
