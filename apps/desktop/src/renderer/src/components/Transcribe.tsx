import { AlertCircle, Ban, Captions, CheckCircle2, Download, FileText, FolderSearch, Loader2 } from 'lucide-react';
import { SPEECH_MODELS, formatDuration, spokenMediaIds, stem, type SpeechModelId } from '@simplecut/core';
import { cancelTranscribe, downloadTranscribeModel, setTranscribeModel, startTranscribe, turnOnSubtitles, useTranscribeJob, type FileJob } from '../actions/transcribe';
import { api } from '../lib/api';
import { useProject } from '../state/project';
import { useUi } from '../state/ui';
import { Modal, formatBytes } from './common';

const close = () => useUi.getState().set({ dialog: null });

/** Standard / High accuracy. Shared by auto captions and Transcribe (one remembered choice). */
export function SpeechModelPicker({ disabled, onChange }: { disabled?: boolean; onChange: (model: SpeechModelId) => void }) {
  const model = useUi((s) => s.prefs.speechModel);
  return (
    <div className="model-picker">
      <span className="label">Accuracy</span>
      <div className="seg" data-testid="speech-model">
        {Object.values(SPEECH_MODELS).map((m) => (
          <button key={m.id} type="button" className={m.id === model ? 'on' : ''} disabled={disabled} onClick={() => onChange(m.id)} data-testid={`speech-model-${m.id}`}>
            {m.name}
          </button>
        ))}
      </div>
      <span className="note">{SPEECH_MODELS[model].note}</span>
    </div>
  );
}

function fileLine(f: FileJob): string {
  const pct = f.fraction != null ? ` · ${Math.round(f.fraction * 100)}%` : '…';
  switch (f.state) {
    case 'waiting':
      return f.existed ? 'Already transcribed: this replaces its .srt and .transcript.txt' : formatDuration(f.durationSec);
    case 'audio':
      return `Reading the sound${pct}`;
    case 'transcribe':
      return `Listening and writing${pct}`;
    case 'done':
      return `Saved ${stem(f.path)}.srt and ${stem(f.path)}.transcript.txt · ${f.lines} lines`;
    case 'empty':
      return 'No speech found, so nothing was saved';
    case 'cancelled':
      return 'Cancelled';
    case 'error':
      return f.message ?? 'Something went wrong';
  }
}

function FileIcon({ f }: { f: FileJob }) {
  if (f.state === 'done') return <CheckCircle2 size={16} color="var(--ok)" />;
  if (f.state === 'error') return <AlertCircle size={16} color="var(--danger)" />;
  if (f.state === 'empty' || f.state === 'cancelled') return <Ban size={16} color="var(--text-3)" />;
  if (f.state === 'audio' || f.state === 'transcribe') return <Loader2 size={16} className="spin" color="var(--accent-strong)" />;
  return <FileText size={16} color="var(--text-3)" />;
}

export function TranscribeDialog() {
  const job = useTranscribeJob();
  const timeline = useProject((s) => s.doc.timeline);
  const working = job.stage === 'working' || job.stage === 'downloading';
  const one = job.files.length === 1 ? job.files[0]! : null;
  const done = job.files.filter((f) => f.state === 'done');
  const heard = new Set(spokenMediaIds(timeline));
  const canSubtitle = job.stage === 'done' && done.some((f) => heard.has(f.mediaId));
  const again = job.files.length > 0 && job.files.every((f) => f.existed);
  const percent = job.fraction != null ? Math.round(job.fraction * 100) : null;
  const model = SPEECH_MODELS[useUi((s) => s.prefs.speechModel)];

  return (
    <Modal title="Transcribe" icon={<FileText size={18} color="var(--accent-strong)" />} onClose={working ? undefined : close} testId="transcribe-dialog" wide>
      <p className="lead">
        SimpleCut listens to {one ? <b>{one.name}</b> : `these ${job.files.length} files`} and saves what's said next to {one ? 'it' : 'each one'}: a <b>.srt</b> subtitle file and a
        readable <b>.transcript.txt</b>. It all runs on this PC. Then <b>Turn on subtitles</b> lines the subtitles up with your edit.
      </p>
      <ul className="missing-list transcribe-list" data-testid="transcribe-files">
        {job.files.map((f) => (
          <li key={f.mediaId} data-state={f.state}>
            <FileIcon f={f} />
            <div className="grow">
              <div className="name">{f.name}</div>
              <div className={`where${f.state === 'error' ? ' error-text' : ''}`}>{fileLine(f)}</div>
              {(f.state === 'audio' || f.state === 'transcribe') && (
                <div className="progress slim">
                  <div className={f.fraction == null ? 'indeterminate' : ''} style={{ width: `${f.fraction != null ? Math.round(f.fraction * 100) : 30}%` }} />
                </div>
              )}
            </div>
            {f.state === 'done' && f.txtPath && (
              <button type="button" className="btn ghost small" onClick={() => api.shell.openTranscript(f.txtPath!)} data-testid="open-transcript">
                Open
              </button>
            )}
          </li>
        ))}
      </ul>
      <SpeechModelPicker disabled={working} onChange={setTranscribeModel} />
      {job.stage === 'needsModel' && (
        <div className="callout">
          <Download size={16} />
          <div>
            {model.name} needs a one-time download of its English speech model ({formatBytes(job.modelBytes)}) from the official whisper.cpp repository. It stays on this PC for next time.
          </div>
        </div>
      )}
      {job.stage === 'downloading' && (
        <>
          <div className="progress">
            <div className={percent == null ? 'indeterminate' : ''} style={{ width: `${percent ?? 30}%` }} />
          </div>
          <div className="progress-meta">
            <span>Downloading the speech model{percent != null ? ` · ${percent}%` : '…'}</span>
          </div>
        </>
      )}
      {job.stage === 'done' && done.length > 0 && (
        <div className="callout ok" data-testid="transcribe-done">
          <CheckCircle2 size={18} />
          <div>
            {done.length === job.files.length ? 'Transcribed.' : `${done.length} of ${job.files.length} files transcribed.`}{' '}
            {canSubtitle ? 'Turn on subtitles to show them on your video, lined up with your edit.' : 'Put the clip on the timeline, then turn on subtitles (Inspector, with nothing selected).'}
          </div>
        </div>
      )}
      {job.stage === 'error' && <div className="callout error">{job.message}</div>}
      <div className="modal-foot" style={{ padding: '14px 0 0' }}>
        {working ? (
          <button type="button" className="btn danger" onClick={cancelTranscribe}>
            Cancel
          </button>
        ) : (
          <>
            {one?.state === 'done' && one.txtPath && (
              <button type="button" className="btn ghost" onClick={() => api.shell.showItemInFolder(one.txtPath!)}>
                <FolderSearch size={14} /> Show file
              </button>
            )}
            <div className="grow" />
            <button type="button" className="btn" onClick={close}>
              {job.stage === 'done' ? 'Done' : 'Close'}
            </button>
            {job.stage === 'needsModel' ? (
              <button type="button" className="btn primary" onClick={() => void downloadTranscribeModel()} data-testid="transcribe-download">
                <Download size={14} /> Download ({formatBytes(job.modelBytes)})
              </button>
            ) : canSubtitle ? (
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  close();
                  void turnOnSubtitles();
                }}
                data-testid="transcribe-subtitles"
              >
                <Captions size={14} /> Turn on subtitles
              </button>
            ) : job.stage === 'ready' || job.stage === 'error' || job.stage === 'done' ? (
              <button type="button" className="btn primary" onClick={() => void startTranscribe()} data-testid="transcribe-start">
                <FileText size={14} /> {again || job.stage === 'done' ? 'Transcribe again' : 'Transcribe'}
              </button>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  );
}
