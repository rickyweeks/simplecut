import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, promises as fs } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { app } from 'electron';
import { buildSpeechJob, parseWhisperJson, speechFromFileArgs, speechModel, transcriptFiles, transcriptPaths, whisperArgs, type CaptionWord, type SpeechModel } from '@simplecut/core';
import type { CaptionModelStatus, CaptionProgress, TranscribeFileRequest, TranscribeFileResult, TranscribeRequest } from '../shared/api';
import { audioSources } from './exporter';
import { CancelledError, binDir, run, runFfmpeg } from './ffmpeg';
import { projectStorage } from './storage';

/**
 * Speech to text runs entirely on this PC: whisper.cpp (shipped with the app) and an English
 * speech model, each model downloaded once on first use (from the official whisper.cpp model
 * repository, checksum-verified) into the app's data folder. It powers auto captions (the
 * timeline's speech) and Transcribe (one media file → .srt + .transcript.txt beside it).
 */

const modelDir = () => join(app.getPath('userData'), 'models');
const modelPath = (m: SpeechModel) => join(modelDir(), m.file);
const whisperPath = () => join(binDir(), 'whisper', 'whisper-cli.exe');
const threads = () => Math.max(2, Math.min(8, cpus().length - 1));

let current: AbortController | null = null;

export function cancelCaptions(): void {
  current?.abort();
}

export async function modelStatus(modelId?: string): Promise<CaptionModelStatus> {
  const m = speechModel(modelId);
  const st = await fs.stat(modelPath(m)).catch(() => null);
  return { model: m.id, ready: !!st && st.size === m.bytes, sizeBytes: m.bytes };
}

/** Downloads a model to a .part file, verifies size and SHA-256, then moves it into place. */
export async function downloadModel(modelId: string | undefined, send: (e: CaptionProgress) => void): Promise<void> {
  const m = speechModel(modelId);
  if ((await modelStatus(m.id)).ready) return;
  if (current) throw new Error('The speech engine is already busy.');
  const controller = new AbortController();
  current = controller;
  await fs.mkdir(modelDir(), { recursive: true });
  const part = `${modelPath(m)}.part`;
  try {
    const res = await fetch(m.url, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`The download failed (HTTP ${res.status}). Check your internet connection and try again.`);
    const total = Number(res.headers.get('content-length')) || m.bytes;
    const hash = createHash('sha256');
    const file = createWriteStream(part);
    let got = 0;
    let last = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        got += value.length;
        if (!file.write(value)) await new Promise<void>((r) => file.once('drain', () => r()));
        if (Date.now() - last > 200) {
          last = Date.now();
          send({ stage: 'download', fraction: Math.min(0.999, got / total) });
        }
      }
    } finally {
      await new Promise<void>((r) => file.end(() => r()));
    }
    if (got !== m.bytes || hash.digest('hex') !== m.sha256) throw new Error('The downloaded speech model is damaged (checksum mismatch). Please try again.');
    await fs.rename(part, modelPath(m));
    send({ stage: 'download', fraction: 1 });
  } catch (err) {
    await fs.rm(part, { force: true }).catch(() => {});
    if (controller.signal.aborted) throw new CancelledError();
    throw err;
  } finally {
    current = null;
  }
}

/** Checks the engine and model are there and takes the busy lock; release with the returned function. */
async function begin(m: SpeechModel): Promise<{ signal: AbortSignal; tempDir: string; done: () => Promise<void> }> {
  if (!(await modelStatus(m.id)).ready) throw new Error('The speech model is not downloaded yet.');
  if (!existsSync(whisperPath())) throw new Error('The speech engine is missing from this installation. Please reinstall SimpleCut.');
  if (current) throw new Error('The speech engine is already busy.');
  const controller = new AbortController();
  current = controller;
  const tempDir = await fs.mkdtemp(join(tmpdir(), 'scut-captions-'));
  return {
    signal: controller.signal,
    tempDir,
    done: async () => {
      current = null;
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** Runs whisper on a 16 kHz mono WAV and returns its timed words. */
async function listen(m: SpeechModel, wav: string, tempDir: string, signal: AbortSignal, send: (e: CaptionProgress) => void, offsetSec: number): Promise<CaptionWord[]> {
  const outBase = join(tempDir, 'words');
  send({ stage: 'transcribe', fraction: 0 });
  await run(whisperPath(), whisperArgs(modelPath(m), wav, outBase, threads(), m.dtw), {
    signal,
    onStderr: (t) => {
      const p = /progress\s*=\s*(\d+)%/.exec(t);
      if (p) send({ stage: 'transcribe', fraction: Number(p[1]) / 100 });
    },
  });
  return parseWhisperJson(await fs.readFile(`${outBase}.json`, 'utf8'), offsetSec);
}

/** Mixes the timeline's speech (no music) to 16 kHz mono and transcribes it into timed words. */
export async function transcribe(req: TranscribeRequest, send: (e: CaptionProgress) => void): Promise<CaptionWord[]> {
  const m = speechModel(req.model);
  const job = await begin(m);
  try {
    const fps = req.doc.timeline.settings.fps;
    const wav = join(job.tempDir, 'speech.wav');
    const audioPathFor = await audioSources(req.doc);
    const { job: mix, files } = buildSpeechJob({ doc: req.doc, range: req.range, outputPath: wav, tempDir: job.tempDir, audioPathFor });
    for (const f of files) await fs.writeFile(f.path, f.content, 'utf8');
    send({ stage: 'audio', fraction: 0 });
    await runFfmpeg(mix.args, {
      signal: job.signal,
      onProgress: (p) => send({ stage: 'audio', fraction: Math.min(1, p.outTimeSec / Math.max(0.1, mix.durationSec)) }),
    });
    return await listen(m, wav, job.tempDir, job.signal, send, req.range.start / fps);
  } finally {
    await job.done();
  }
}

/**
 * Transcribes one media file and saves `<name>.srt` and `<name>.transcript.txt` next to it
 * (replacing earlier ones; the UI says so before it starts). Nothing is written when no speech
 * is found.
 */
export async function transcribeFile(req: TranscribeFileRequest, send: (e: CaptionProgress) => void): Promise<TranscribeFileResult> {
  const m = speechModel(req.model);
  const job = await begin(m);
  try {
    const wav = join(job.tempDir, 'speech.wav');
    send({ stage: 'audio', fraction: 0 });
    try {
      await runFfmpeg(speechFromFileArgs(req.path, wav), {
        signal: job.signal,
        onProgress: (p) => send({ stage: 'audio', fraction: Math.min(1, p.outTimeSec / Math.max(0.1, req.durationSec)) }),
      });
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      throw new Error('SimpleCut could not read the sound in this file.');
    }
    const words = await listen(m, wav, job.tempDir, job.signal, send, 0);
    const files = transcriptFiles(words);
    if (!files.captions.length) return { captions: 0, words: 0 };
    const paths = transcriptPaths(req.path);
    const srtPath = normalize(paths.srt);
    const txtPath = normalize(paths.txt);
    try {
      await projectStorage.writeText(srtPath, files.srt);
      await projectStorage.writeText(txtPath, files.txt);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new Error(`SimpleCut can't save the transcript in ${dirname(srtPath)}${code ? ` (${code})` : ''}. Is the folder read-only?`);
    }
    return { srtPath, txtPath, captions: files.captions.length, words: words.length };
  } finally {
    await job.done();
  }
}
