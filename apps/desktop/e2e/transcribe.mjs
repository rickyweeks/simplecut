/**
 * Transcribe and subtitles end-to-end test (run after `electron-vite build`):  node e2e/transcribe.mjs
 *
 * Through the real UI with the real whisper.cpp: right-click a video in the Media bin →
 * Transcribe (the model prompt for both accuracies, then <name>.srt and <name>.transcript.txt
 * appear next to the video and a CC badge in the bin), edit it with Remove pauses (jump cuts),
 * Turn on subtitles, and check they line up with an independent Auto captions pass over the
 * edited timeline. Then subtitles off and on, Re-sync after another cut, the .txt export and
 * Open transcript. Screenshots go to e2e-output/.
 *
 * Needs the speech model in apps/desktop/.models (see README) and Windows' speech voice.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const shots = join(appDir, 'e2e-output');
mkdirSync(shots, { recursive: true });
const ffmpeg = join(appDir, 'resources', 'bin', 'ffmpeg.exe');
const model = join(appDir, '.models', 'ggml-base.en.bin');
if (!existsSync(model)) {
  console.error('The speech model is missing: put ggml-base.en.bin in apps/desktop/.models (see README).');
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), 'simplecut-tr-'));
const userData = join(work, 'user-data');
const videos = join(work, 'My videos');
mkdirSync(videos);
const ff = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 30 });
const step = (n) => console.log(`\n▶ ${n}`);
function check(cond, msg) {
  if (!cond) throw new Error(`Check failed: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

step('Generating a talking clip (Windows voice, with pauses)');
const speech = join(work, 'speech.wav');
const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">Welcome back to the channel.<break time="1800ms"/>Today we are flying the new drone over the lake.<break time="1500ms"/>Here we go!</speak>`;
execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${speech}'); $s.SpeakSsml('${ssml}'); $s.Dispose()`,
]);
const talk = join(videos, 'Lake flight – día 1.mp4');
ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=30', '-i', speech, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', talk]);
const srtPath = join(videos, 'Lake flight – día 1.srt');
const txtPath = join(videos, 'Lake flight – día 1.transcript.txt');

const app = await electron.launch({ executablePath: electronPath, args: [appDir], cwd: appDir, env: { ...process.env, SIMPLECUT_USER_DATA: userData, ELECTRON_RENDERER_URL: '' } });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const press = async (key, n = 1) => {
  for (let i = 0; i < n; i++) await page.keyboard.press(key);
};
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
const clipsOn = (label) => page.locator(`[data-testid="track-${label}"] ~ .tl-lane [data-testid="clip"]`);
const stubSave = (p) => app.evaluate(({ dialog }, f) => {
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: f });
}, p);
const waitFile = async (p, ms = 30000) => {
  const t0 = Date.now();
  while (!existsSync(p)) {
    if (Date.now() - t0 > ms) throw new Error(`Timed out waiting for ${p}`);
    await page.waitForTimeout(200);
  }
};
const projectPath = join(work, 'subtitles.scut');
let saved = false;
/** Saves the project and returns its captions track as [{ text, start, end }] in seconds, plus the track. */
async function captionsOnDisk() {
  if (!saved) await stubSave(projectPath);
  const before = existsSync(projectPath) ? readFileSync(projectPath, 'utf8') : '';
  await press('Control+s');
  const t0 = Date.now();
  while (!existsSync(projectPath) || readFileSync(projectPath, 'utf8') === before) {
    if (Date.now() - t0 > 10000) throw new Error('The project was not saved');
    await page.waitForTimeout(100);
  }
  saved = true;
  const { timeline } = JSON.parse(readFileSync(projectPath, 'utf8'));
  const track = timeline.tracks.find((t) => t.captions);
  const fps = timeline.settings.fps;
  const caps = track
    ? Object.values(timeline.clips)
        .filter((c) => c.trackId === track.id && c.text)
        .sort((a, b) => a.start - b.start)
        .map((c) => ({ text: c.text.content, start: c.start / fps, end: (c.start + c.duration) / fps }))
    : [];
  return { caps, track, timeline };
}
const norm = (t) => t.toLowerCase().replace(/[^a-z ]/g, '').trim();

try {
  await page.waitForSelector('[data-testid="timeline"]');
  await page.click('[data-testid="tutorial-skip"]', { timeout: 5000 }).catch(() => {});

  step('Import, then right-click → Transcribe');
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, talk);
  await page.click('.topbar [aria-label="Import media"]');
  await page.waitForSelector('[data-testid="bin-item"]');
  check((await page.locator('[data-testid="bin-cc"]').count()) === 0, 'no CC badge before transcribing');
  await page.click('[data-testid="bin-item"]', { button: 'right' });
  await page.waitForSelector('[data-testid="context-menu"]');
  await shot('40-bin-menu');
  check((await page.textContent('[data-testid="menu-transcribe"]'))?.includes('Transcribe…'), 'the bin menu offers Transcribe…');
  await page.click('[data-testid="menu-transcribe"]');
  await page.waitForSelector('[data-testid="transcribe-dialog"]');
  await page.waitForSelector('[data-testid="transcribe-download"]', { timeout: 10000 });
  check(/141(\.\d)? MB/.test((await page.textContent('[data-testid="transcribe-download"]')) ?? ''), 'asks before the one-time Standard model download (141 MB)');
  await page.click('[data-testid="speech-model-small.en"]');
  await page.waitForFunction(() => /465(\.\d)? MB/.test(document.querySelector('[data-testid="transcribe-download"]')?.textContent ?? ''), null, { timeout: 5000 });
  check(true, 'High accuracy asks for its own model (465 MB)');
  await shot('41-transcribe-model');
  // Instead of downloading in a test, put the verified Standard model where the app keeps it.
  mkdirSync(join(userData, 'models'), { recursive: true });
  linkSync(model, join(userData, 'models', 'ggml-base.en.bin'));
  await page.click('[data-testid="speech-model-base.en"]');
  await page.waitForSelector('[data-testid="transcribe-start"]', { timeout: 5000 });
  check((await page.textContent('[data-testid="transcribe-start"]'))?.trim() === 'Transcribe', 'Standard is ready: Transcribe');
  await page.click('[data-testid="transcribe-start"]');
  await page.waitForSelector('[data-testid="transcribe-done"]', { timeout: 120000 });
  await shot('42-transcribed');
  check(existsSync(srtPath) && existsSync(txtPath), '.srt and .transcript.txt saved next to the video (name with spaces and accents)');
  const srt = readFileSync(srtPath, 'utf8');
  const txt = readFileSync(txtPath, 'utf8');
  check(/^1\r\n00:00:0\d,\d{3} --> 00:00:0\d,\d{3}\r\nWelcome back to the channel\.\r\n/.test(srt), '.srt starts with the first line, timed');
  check(/welcome back to the channel/i.test(txt) && /here we go/i.test(txt), `.transcript.txt reads "${txt.trim().slice(0, 60)}…"`);
  await press('Escape');
  await page.waitForSelector('[data-testid="bin-cc"]', { timeout: 5000 });
  check(true, 'CC badge on the transcribed video');

  step('Edit: insert the clip, then Remove pauses (jump cuts)');
  await page.dblclick('[data-testid="bin-item"]');
  await page.waitForTimeout(400);
  await press('Home');
  await press('i');
  await press('End');
  await press('o');
  await press(',');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="clip"]').length >= 2, null, { timeout: 5000 });
  await clipsOn('A1').first().click({ position: { x: 40, y: 30 } });
  await page.click('[data-testid="find-silences"]');
  await page.waitForSelector('[data-testid="silence-region"]', { timeout: 30000 });
  await page.click('[data-testid="remove-silences"]');
  await page.waitForSelector('[data-testid="silence-region"]', { state: 'detached' });
  const pieces = await clipsOn('A1').count();
  check(pieces >= 3, `pauses removed: the talk is ${pieces} pieces`);

  step('Turn on subtitles');
  await press('Escape');
  await page.click('[data-testid="timeline"] .tl-ruler', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.waitForSelector('[data-testid="subtitles-on"]', { timeout: 5000 });
  await page.click('[data-testid="subtitles-on"]');
  await page.waitForSelector('[data-testid="subtitles-toggle"]', { timeout: 10000 });
  const subs = (await captionsOnDisk()).caps;
  check(subs.length >= 3 && /welcome back/i.test(subs[0].text) && subs.some((s) => /here we go/i.test(s.text)), `${subs.length} subtitles on the captions track ("${subs[0].text}" … "${subs.at(-1).text}")`);
  await page.click('[data-testid="program-tc"]');
  await press('Home');
  await press('Shift+ArrowRight', 6);
  await page.waitForTimeout(500);
  await shot('43-subtitles');

  step('They match an independent Auto captions pass over the edited timeline');
  await press('Escape');
  await page.click('[data-testid="auto-captions"]');
  await page.click('[data-testid="captions-create"]');
  await page.waitForSelector('[data-testid="captions-done"]', { timeout: 120000 });
  await press('Escape');
  const reference = (await captionsOnDisk()).caps;
  const pairs = subs.map((s) => [s, reference.find((r) => norm(r.text) === norm(s.text))]).filter(([, r]) => r);
  const worst = Math.max(...pairs.map(([s, r]) => Math.abs(s.start - r.start)));
  check(pairs.length >= 2, `${pairs.length} of ${subs.length} lines heard the same way by both`);
  check(worst < 0.35, `each starts within ${worst.toFixed(2)} s of where auto captions put it`);

  step('Re-sync puts the subtitles back');
  await page.click('[data-testid="subtitles-resync"]');
  await page.waitForTimeout(300);
  const resynced = (await captionsOnDisk()).caps;
  check(JSON.stringify(resynced) === JSON.stringify(subs), 'same subtitles as before');

  step('Subtitles off and on');
  await page.click('[data-testid="subtitles-toggle"]');
  check((await captionsOnDisk()).track.hidden === true && (await page.textContent('[data-testid="subtitles-toggle"]')).includes('Off'), 'off hides the captions track');
  await page.click('[data-testid="subtitles-toggle"]');
  check((await captionsOnDisk()).track.hidden === false, 'on shows it again');

  step('Re-sync after another edit');
  await clipsOn('A1').first().click({ position: { x: 20, y: 30 } });
  await press('Delete'); // ripple delete: the first sentence goes, everything moves up
  await press('Escape');
  await page.click('[data-testid="subtitles-resync"]');
  await page.waitForTimeout(300);
  const after = (await captionsOnDisk()).caps;
  check(!after.some((s) => /welcome/i.test(s.text)), 'the deleted sentence has no subtitle');
  check(after[0].start < 0.6 && /today/i.test(after[0].text), `the next sentence's subtitle moved up with it (${after[0].start.toFixed(2)} s: "${after[0].text}")`);

  step('Save the transcript of the edit as .txt');
  const outTxt = join(work, 'edit transcript.txt');
  await stubSave(outTxt);
  await page.click('[data-testid="export-transcript"]');
  await waitFile(outTxt);
  const editTxt = readFileSync(outTxt, 'utf8');
  check(/^Today we are flying/.test(editTxt) && /here we go/i.test(editTxt), `.txt: "${editTxt.trim()}"`);
  await stubSave(projectPath);

  step('Open transcript from the bin menu');
  await app.evaluate(({ shell }) => {
    globalThis.__opened = null;
    shell.openPath = async (p) => {
      globalThis.__opened = p;
      return '';
    };
  });
  await page.click('[data-testid="bin-item"]', { button: 'right' });
  check((await page.textContent('[data-testid="menu-transcribe"]'))?.includes('Transcribe again'), 'the menu now says Transcribe again…');
  await page.click('[data-testid="menu-open-transcript"]');
  await page.waitForTimeout(300);
  const opened = await app.evaluate(() => globalThis.__opened);
  check(opened?.endsWith('Lake flight – día 1.transcript.txt'), `opens the .transcript.txt (${opened})`);

  check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  console.log('\nTranscribe e2e passed.');
} finally {
  await app.close().catch(() => {});
  rmSync(work, { recursive: true, force: true });
}
