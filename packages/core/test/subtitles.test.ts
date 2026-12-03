import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GROUPING,
  SPEECH_MODELS,
  addCaptions,
  captionsTrack,
  clipsOnTrack,
  parseSrt,
  speechModel,
  splitLongCaptions,
  spokenMediaIds,
  srtFromCaptions,
  subtitlesForTimeline,
  timelineCaptions,
  transcriptFiles,
  transcriptPaths,
  transcriptText,
  whisperArgs,
  type Caption,
  type Timeline,
} from '../src';
import { expectValid, put, setup } from './helpers';

const near = (got: number, want: number) => expect(got).toBeCloseTo(want, 3);

describe('.srt', () => {
  it('writes numbered cues with Windows line endings and reads them back', () => {
    const caps: Caption[] = [
      { text: 'Welcome back.', start: 0.5, end: 1.75 },
      { text: '  ', start: 2, end: 3 },
      { text: 'Today we fly.', start: 3661.0004, end: 3662.5 },
    ];
    const srt = srtFromCaptions(caps);
    expect(srt).toBe('1\r\n00:00:00,500 --> 00:00:01,750\r\nWelcome back.\r\n\r\n2\r\n01:01:01,000 --> 01:01:02,500\r\nToday we fly.\r\n');
    expect(parseSrt(srt)).toEqual([
      { text: 'Welcome back.', start: 0.5, end: 1.75 },
      { text: 'Today we fly.', start: 3661, end: 3662.5 },
    ]);
  });

  it('reads the .srt files other tools write', () => {
    const text = [
      '\uFEFF1',
      '00:00:01.5 --> 00:00:03,250',
      '<i>Two lines</i>',
      'of {\\an8}text &amp; tags',
      '3',
      '00:04,000 --> 00:05,000', // no hours, no blank line before it
      'Short form',
      '',
      '',
      '00:00:06,000 --> 00:00:07,000', // no cue number
      '42',
      '',
      '4',
      '00:00:09,000 --> 00:00:09,000', // no length: skipped
      'Nothing',
      '',
      '5',
      '00:00:08,000 --> 00:00:08,900',
      '',
    ].join('\n');
    expect(parseSrt(text)).toEqual([
      { text: 'Two lines of text & tags', start: 1.5, end: 3.25 },
      { text: 'Short form', start: 4, end: 5 },
      { text: '42', start: 6, end: 7 },
    ]);
  });

  it('returns nothing for text that is not subtitles', () => {
    expect(parseSrt('')).toEqual([]);
    expect(parseSrt('just some notes\r\nabout the video')).toEqual([]);
  });
});

describe('long cues', () => {
  it('splits a whole-sentence cue into caption-sized pieces over the same time', () => {
    const long: Caption = { text: 'We saw some oscillation in the roll axis during aggressive maneuvers, so the team lowered the rate gains.', start: 10, end: 16 };
    const short: Caption = { text: 'Good morning.', start: 16.2, end: 17 };
    const out = splitLongCaptions([long, short]);
    expect(out.length).toBeGreaterThan(3);
    expect(out.every((c) => c.text.length <= DEFAULT_GROUPING.maxChars)).toBe(true);
    expect(out.slice(0, -1).map((c) => c.text).join(' ')).toBe(long.text);
    // Pieces stay inside the cue, in order, and touch each other.
    near(out[0]!.start, 10);
    near(out[out.length - 2]!.end, 16);
    for (let i = 1; i < out.length - 1; i++) near(out[i]!.start, out[i - 1]!.end);
    // Never mixed with the next cue, which is left alone.
    expect(out[out.length - 1]).toEqual(short);
  });

  it('gives each piece time in proportion to its letters', () => {
    const out = splitLongCaptions([{ text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbb', start: 0, end: 5 }]);
    expect(out.map((c) => c.text)).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']);
    near(out[0]!.end, 5 * (33 / 50));
  });
});

describe('transcript text', () => {
  const caps: Caption[] = [
    { text: 'Good morning everyone.', start: 0, end: 1.5 },
    { text: 'Today we review the flights.', start: 1.6, end: 3.5 },
    // A long pause, but mid-sentence: same paragraph.
    { text: 'The pack sagged to', start: 3.6, end: 4.5 },
    { text: '3.4 volts per cell.', start: 8, end: 9.5 },
    // A long pause after a sentence: new paragraph.
    { text: 'Next, the battery.', start: 12, end: 13 },
  ];

  it('breaks paragraphs at long pauses after a sentence', () => {
    expect(transcriptText(caps)).toBe('Good morning everyone. Today we review the flights. The pack sagged to 3.4 volts per cell.\r\n\r\nNext, the battery.\r\n');
  });

  it('breaks a very long paragraph at the next sentence end', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ text: `Sentence number ${i} is here.`, start: i, end: i + 0.9 }));
    const paragraphs = transcriptText(many).trim().split('\r\n\r\n');
    expect(paragraphs.length).toBeGreaterThan(1);
    expect(paragraphs.every((p) => p.length < 760 && p.endsWith('.'))).toBe(true);
  });

  it('is empty without words', () => {
    expect(transcriptText([])).toBe('');
  });

  it('makes both files from timed words', () => {
    const words = 'Welcome back to the channel. Today we fly.'.split(' ').map((text, i) => ({ text, start: i * 0.4 + (i >= 5 ? 1.5 : 0), end: i * 0.4 + 0.35 + (i >= 5 ? 1.5 : 0) }));
    const files = transcriptFiles(words);
    expect(files.captions.map((c) => c.text)).toEqual(['Welcome back to the channel.', 'Today we fly.']);
    expect(parseSrt(files.srt).map((c) => c.text)).toEqual(['Welcome back to the channel.', 'Today we fly.']);
    expect(files.txt).toBe('Welcome back to the channel. Today we fly.\r\n');
  });

  it('saves next to the media, named after it', () => {
    const p = transcriptPaths('C:\\Videos\\Day 1\\Flight test.v2.mp4');
    expect(p.srt).toMatch(/^C:[\\/]Videos[\\/]Day 1[\\/]Flight test\.v2\.srt$/);
    expect(p.txt).toMatch(/^C:[\\/]Videos[\\/]Day 1[\\/]Flight test\.v2\.transcript\.txt$/);
  });
});

describe('subtitles lined up with the edit', () => {
  // m1 is a 60 s talking clip, transcribed (times in seconds into the file).
  const transcript: Caption[] = [
    { text: 'before the clip', start: 1, end: 2 },
    { text: 'starts just before', start: 4.5, end: 5.5 },
    { text: 'fully inside', start: 6, end: 8 },
    { text: 'mostly inside', start: 14, end: 15.5 },
    { text: 'mostly outside', start: 14.8, end: 16 },
    { text: 'after the clip', start: 20, end: 21 },
  ];

  function edit(): { tl: Timeline; A1: string; A2: string; V1: string } {
    const { tl: empty, V1, A1, A2 } = setup();
    // Source 5 s..15 s of m1 placed at 3 s on the timeline (30 fps), linked to its picture.
    let tl = put(empty, { id: 'v', trackId: V1, start: 90, duration: 300, sourceIn: 150, linkId: 'L' });
    tl = put(tl, { id: 'a', trackId: A1, start: 90, duration: 300, sourceIn: 150, linkId: 'L' });
    return { tl, A1, A2, V1 };
  }

  it('shows the lines for the part of the file the clip plays, where the clip is', () => {
    const { tl } = edit();
    const subs = subtitlesForTimeline(tl, { m1: transcript });
    expect(subs.map((s) => s.text)).toEqual(['starts just before', 'fully inside', 'mostly inside']);
    near(subs[0]!.start, 3); // clipped to the clip's start
    near(subs[0]!.end, 3.5);
    near(subs[1]!.start, 4);
    near(subs[1]!.end, 6);
    near(subs[2]!.start, 12);
    near(subs[2]!.end, 13); // clipped to the clip's end
  });

  it('follows cuts, moves and speed', () => {
    const { tl: base, A1 } = edit();
    // Cut out 7 s..9 s of the source: the clip becomes 5-7 s at 3 s, and 9-15 s at 5 s.
    let tl = put({ ...base, clips: {} }, { id: 'a1', trackId: A1, start: 90, duration: 60, sourceIn: 150 });
    tl = put(tl, { id: 'a2', trackId: A1, start: 150, duration: 180, sourceIn: 270 });
    const cut = subtitlesForTimeline(tl, { m1: transcript });
    expect(cut.map((s) => s.text)).toEqual(['starts just before', 'fully inside', 'mostly inside']);
    // "fully inside" (6-8 s) lost its second half to the cut; the half that's heard shows.
    near(cut[1]!.start, 4);
    near(cut[1]!.end, 5);
    // Later material moved 2 s earlier.
    near(cut[2]!.start, 10);

    // A jump cut (Remove pauses) through the middle of a line: 6.9-7.1 s removed. Both sides are
    // heard, so the line stays one caption across the cut.
    let jump = put({ ...base, clips: {} }, { id: 'j1', trackId: A1, start: 90, duration: 57, sourceIn: 150 });
    jump = put(jump, { id: 'j2', trackId: A1, start: 147, duration: 237, sourceIn: 213 });
    const across = subtitlesForTimeline(jump, { m1: transcript }).filter((s) => s.text === 'fully inside');
    expect(across).toHaveLength(1);
    near(across[0]!.start, 4);
    near(across[0]!.end, 5.8);

    // Twice as fast from the start of the file: 6-8 s of source shows at 3-4 s.
    const fast = put({ ...base, clips: {} }, { id: 'f', trackId: A1, start: 0, duration: 300, sourceIn: 0, speed: 2 });
    const sped = subtitlesForTimeline(fast, { m1: transcript }).find((s) => s.text === 'fully inside')!;
    near(sped.start, 3);
    near(sped.end, 4);
  });

  it('only uses what is heard: no music track, muted tracks or picture-only clips', () => {
    const { tl: base, A1, A2, V1 } = edit();
    expect(subtitlesForTimeline({ ...base, clips: { v: base.clips.v! } }, { m1: transcript })).toEqual([]);
    const muted = { ...base, tracks: base.tracks.map((t) => (t.id === A1 ? { ...t, muted: true } : t)) };
    expect(subtitlesForTimeline(muted, { m1: transcript })).toEqual([]);
    const music = { ...base, tracks: base.tracks.map((t) => (t.id === A1 ? { ...t, music: true } : t)) };
    expect(subtitlesForTimeline(music, { m1: transcript })).toEqual([]);
    // Another track soloed: A1 isn't heard.
    const solo = { ...base, tracks: base.tracks.map((t) => (t.id === A2 ? { ...t, solo: true } : t)) };
    expect(subtitlesForTimeline(solo, { m1: transcript })).toEqual([]);
    // Files without a transcript add nothing.
    expect(subtitlesForTimeline(base, { m2: transcript })).toEqual([]);
    expect(V1).toBe('t1');
  });

  it('shows a line once when the same audio plays on two tracks', () => {
    const { tl: base, A2 } = edit();
    const doubled = put(base, { id: 'a-copy', trackId: A2, start: 90, duration: 300, sourceIn: 150 });
    expect(subtitlesForTimeline(doubled, { m1: transcript }).map((s) => s.text)).toEqual(['starts just before', 'fully inside', 'mostly inside']);
  });

  it('lists the files whose words are heard, in timeline order', () => {
    const { tl: base, A1, A2 } = edit();
    let tl = put(base, { id: 'b', trackId: A1, start: 0, duration: 60, mediaId: 'm2' });
    tl = put(tl, { id: 'song', trackId: A2, start: 0, duration: 900, mediaId: 'song' });
    tl = { ...tl, tracks: tl.tracks.map((t) => (t.id === A2 ? { ...t, music: true } : t)) };
    expect(spokenMediaIds(tl)).toEqual(['m2', 'm1']);
  });

  it('turns on as caption clips that land on the right frames and read back the same', () => {
    const { tl } = edit();
    const subs = subtitlesForTimeline(tl, { m1: splitLongCaptions(transcript) });
    const { timeline, count } = addCaptions(tl, subs, 'clean', { start: 0, end: 1000 });
    expectValid(timeline);
    expect(count).toBe(3);
    const clips = clipsOnTrack(timeline, captionsTrack(timeline)!.id);
    expect(clips.map((c) => [c.start, c.start + c.duration, c.text!.content])).toEqual([
      [90, 105, 'starts just before'],
      [120, 180, 'fully inside'],
      [360, 390, 'mostly inside'],
    ]);
    // And the .txt / .srt of the timeline read them back.
    expect(timelineCaptions(timeline).map((c) => c.text)).toEqual(['starts just before', 'fully inside', 'mostly inside']);
    expect(transcriptText(timelineCaptions(timeline))).toBe('starts just before fully inside mostly inside\r\n');
  });
});

describe('speech models', () => {
  it('knows the standard and high-accuracy English models, defaulting to standard', () => {
    expect(SPEECH_MODELS['base.en'].bytes).toBe(147_964_211);
    expect(SPEECH_MODELS['small.en'].file).toBe('ggml-small.en.bin');
    expect(Object.values(SPEECH_MODELS).every((m) => /^[0-9a-f]{64}$/.test(m.sha256) && m.url.endsWith(m.file))).toBe(true);
    expect(speechModel('small.en').id).toBe('small.en');
    expect(speechModel('nonsense').id).toBe('base.en');
    expect(speechModel(undefined).id).toBe('base.en');
  });

  it('runs whisper with the DTW preset of the model and a punctuated style prompt', () => {
    const args = whisperArgs('m.bin', 'a.wav', 'out', 0, 'small.en');
    expect(args[args.indexOf('-dtw') + 1]).toBe('small.en');
    expect(args[args.indexOf('-t') + 1]).toBe('1');
    const prompt = args[args.indexOf('--prompt') + 1]!;
    expect(prompt).toMatch(/^[A-Z].*[,].*\.$/);
  });
});
