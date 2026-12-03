/**
 * The English speech models SimpleCut can use (whisper.cpp's official GGML builds of OpenAI's
 * Whisper). Each is downloaded once, on first use and after asking, and checked against its
 * SHA-256 before it is used.
 */

export type SpeechModelId = 'base.en' | 'small.en';

export interface SpeechModel {
  id: SpeechModelId;
  /** What the UI calls it. */
  name: string;
  /** One line for the UI: what you get. */
  note: string;
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  /** whisper-cli's -dtw preset for word timing. */
  dtw: string;
}

const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

export const SPEECH_MODELS: Record<SpeechModelId, SpeechModel> = {
  'base.en': {
    id: 'base.en',
    name: 'Standard',
    note: 'Quick. Good for clear speech.',
    file: 'ggml-base.en.bin',
    url: `${HF}ggml-base.en.bin`,
    sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
    bytes: 147_964_211,
    dtw: 'base.en',
  },
  'small.en': {
    id: 'small.en',
    name: 'High accuracy',
    note: 'About 3× slower. Better with accents, background noise and unusual words.',
    file: 'ggml-small.en.bin',
    url: `${HF}ggml-small.en.bin`,
    sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
    bytes: 487_614_201,
    dtw: 'small.en',
  },
};

export const DEFAULT_SPEECH_MODEL: SpeechModelId = 'base.en';

export const speechModel = (id: string | undefined): SpeechModel => SPEECH_MODELS[id as SpeechModelId] ?? SPEECH_MODELS[DEFAULT_SPEECH_MODEL];
