/**
 * Transcribe a media file and line its subtitles up with an edit, with the real FFmpeg and
 * whisper.cpp: the same steps the app's main process runs (speechFromFileArgs → whisper-cli →
 * transcriptFiles → .srt/.txt beside the file), then parseSrt → subtitlesForTimeline.
 * Needs apps/desktop/.models/ggml-base.en.bin (skipped without it) and Windows' speech voice.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createTimeline,
  parseSrt,
  parseWhisperJson,
  sequentialIds,
  speechFromFileArgs,
  splitLongCaptions,
  subtitlesForTimeline,
  transcriptFiles,
  transcriptPaths,
  whisperArgs,
  type Clip,
  type Timeline,
} from '@simplecut/core';

const bin = join(__dirname, '..', 'resources', 'bin');
const ffmpeg = join(bin, 'ffmpeg.exe');
const whisper = join(bin, 'whisper', 'whisper-cli.exe');
const model = join(__dirname, '..', '.models', 'ggml-base.en.bin');
const ready = existsSync(ffmpeg) && existsSync(whisper) && existsSync(model);
const dir = ready ? mkdtempSync(join(tmpdir(), 'scut-transcribe-')) : '';

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const put = (tl: Timeline, c: Partial<Clip> & Pick<Clip, 'id' | 'start' | 'duration' | 'sourceIn'>): Timeline => ({
  ...tl,
  clips: { ...tl.clips, [c.id]: { trackId: 't4', mediaId: 'talk', kind: 'audio', ...c } as Clip },
});

describe.skipIf(!ready)('Transcribe a file, then subtitles from it (real whisper.cpp)', () => {
  it('saves a .srt and a paragraph .transcript.txt next to the video, and the .srt lines up with a cut', () => {
    // A talking video: two paragraphs with a 3 s pause, Windows' built-in voice, in a folder and
    // file name with spaces and non-ASCII letters (FFmpeg and whisper get them as arguments).
    const wav = join(dir, 'voice.wav');
    const ssml =
      '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">Good morning everyone. Today we are reviewing the flight tests from last week.' +
      '<break time="3s"/>Next, the battery. The pack sagged to three point four volts per cell.</speak>';
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wav}'); $s.SpeakSsml('${ssml}'); $s.Dispose()`]);
    const video = join(dir, 'Flight review – día 1.mp4');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=40', '-i', wav, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', video]);

    // What main's transcribeFile does.
    const speech = join(dir, 'speech.wav');
    execFileSync(ffmpeg, speechFromFileArgs(video, speech), { stdio: ['ignore', 'ignore', 'pipe'] });
    const outBase = join(dir, 'words');
    execFileSync(whisper, whisperArgs(model, speech, outBase, 4), { stdio: ['ignore', 'ignore', 'pipe'] });
    const words = parseWhisperJson(readFileSync(`${outBase}.json`, 'utf8'));
    const files = transcriptFiles(words);
    const paths = transcriptPaths(video);
    writeFileSync(paths.srt, files.srt, 'utf8');
    writeFileSync(paths.txt, files.txt, 'utf8');
    expect(existsSync(join(dir, 'Flight review – día 1.srt'))).toBe(true);
    expect(existsSync(join(dir, 'Flight review – día 1.transcript.txt'))).toBe(true);

    // The readable transcript: the pause splits it into two paragraphs.
    const txt = readFileSync(paths.txt, 'utf8');
    const paragraphs = txt.trim().split('\r\n\r\n');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.toLowerCase()).toContain('good morning everyone');
    expect(paragraphs[1]!.toLowerCase()).toMatch(/^next, the battery/);
    expect(paragraphs[1]).toMatch(/3\.4 volts|three point four volts/i);

    // The .srt reads back as short, ordered captions.
    const lines = parseSrt(readFileSync(paths.srt, 'utf8'));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.every((l) => l.text.length <= 32 && l.end > l.start)).toBe(true);
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.start).toBeGreaterThanOrEqual(lines[i - 1]!.end - 1e-6);
    expect(lines[0]!.start).toBeLessThan(0.8);
    const next = lines.find((l) => /^next/i.test(l.text))!;
    expect(next).toBeTruthy();
    // It comes after the 3 s pause, not straight after the first paragraph.
    const before = lines[lines.indexOf(next) - 1]!;
    expect(next.start - before.end).toBeGreaterThan(1.5);

    // An edit that keeps only the second paragraph (from 0.3 s before "Next") and places it
    // 2 s into the timeline: its subtitles move with it, and the first paragraph's don't show.
    const fps = 30;
    const inSec = next.start - 0.3;
    let tl = createTimeline(sequentialIds('t'));
    tl = put(tl, { id: 'A', start: 2 * fps, duration: Math.round((lines.at(-1)!.end - inSec + 0.5) * fps), sourceIn: Math.round(inSec * fps) });
    const subs = subtitlesForTimeline(tl, { talk: splitLongCaptions(lines) });
    expect(subs[0]!.text).toBe(next.text);
    expect(Math.abs(subs[0]!.start - (2 + (next.start - Math.round(inSec * fps) / fps)))).toBeLessThan(0.02);
    expect(subs.map((s) => s.text).join(' ').toLowerCase()).not.toContain('good morning');
    expect(subs.length).toBe(lines.length - lines.indexOf(next));
  }, 180_000);
});
