import { memo, useEffect, useState } from 'react';
import { AudioLines, FileText, Film, FolderInput, FolderSearch, Image as ImageIcon, Import, MonitorPlay } from 'lucide-react';
import { formatDuration, needsProxy, transcriptPaths, type MediaItem } from '@simplecut/core';
import { importDialog, importPaths } from '../actions/project';
import { openTranscribe, refreshTranscripts, useTranscripts } from '../actions/transcribe';
import { api, beginDrag, endDrag } from '../lib/api';
import { useAssets, type MediaAssets } from '../state/assets';
import { getDoc, useProject } from '../state/project';
import { useSource } from '../state/source';
import { useUi } from '../state/ui';
import { IconButton } from './common';
import { openContextMenu } from './ContextMenu';
import { TitlesGrid, TransitionsList } from './Library';

export function osFilePaths(e: React.DragEvent): string[] {
  return [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
}

export const isOsFileDrag = (e: React.DragEvent) => [...e.dataTransfer.types].includes('Files');

export function MediaBin() {
  const media = useProject((s) => s.doc.media);
  const focused = useUi((s) => s.focus === 'bin');
  const [dropping, setDropping] = useState(false);
  const [tab, setTab] = useState<'media' | 'titles' | 'transitions'>('media');
  // Reversed copies are made by SimpleCut and belong to their clips, not the bin.
  const items = Object.values(media).filter((m) => !m.derived);
  const paths = items.map((m) => m.path).join('\n');

  // Which files have a transcript beside them: checked on import, and again when the window
  // comes back (a .srt may have been made or edited outside SimpleCut).
  useEffect(() => {
    const check = () => void refreshTranscripts(paths ? paths.split('\n') : []);
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [paths]);

  return (
    <section
      className={`panel${focused ? ' focused' : ''}`}
      onPointerDown={() => useUi.getState().set({ focus: 'bin' })}
      onDragOver={(e) => {
        if (!isOsFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!isOsFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDropping(false);
        void importPaths(osFilePaths(e));
      }}
      data-testid="media-bin"
    >
      <div className="panel-header bin-tabs">
        <button type="button" className={tab === 'media' ? 'on' : ''} onClick={() => setTab('media')} data-testid="tab-media">
          Media{items.length ? <span className="count">{items.length}</span> : null}
        </button>
        <button type="button" className={tab === 'titles' ? 'on' : ''} onClick={() => setTab('titles')} data-testid="tab-titles">
          Titles
        </button>
        <button type="button" className={tab === 'transitions' ? 'on' : ''} onClick={() => setTab('transitions')} data-testid="tab-transitions">
          Transitions
        </button>
        <div className="grow" />
        <IconButton icon={<Import size={16} />} label="Import media" kbd="Ctrl+I" onClick={() => void importDialog()} small />
      </div>
      <div className={`panel-body${dropping ? ' drop-target' : ''}`}>
        {tab === 'titles' ? (
          <TitlesGrid />
        ) : tab === 'transitions' ? (
          <TransitionsList />
        ) : items.length === 0 ? (
          <div className="empty">
            <div>
              <FolderInput className="empty-icon" size={28} />
              <h3>Drag videos here to start</h3>
              Or import MP4, MOV, MKV, WebM, AVI, MP3, WAV, AAC, PNG and JPG files.
              <br />
              <button type="button" className="btn" onClick={() => void importDialog()}>
                <Import size={14} /> Import media
              </button>
            </div>
          </div>
        ) : (
          <div className="bin-grid">
            {items.map((m) => (
              <BinItemHost key={m.id} media={m} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function BinItemHost({ media }: { media: MediaItem }) {
  const assets = useAssets((s) => s.byPath[media.path]);
  const offline = useAssets((s) => !!s.offline[media.id]);
  const selected = useUi((s) => s.selection.mediaIds.includes(media.id));
  const inSource = useSource((s) => s.mediaId === media.id);
  const transcribed = useTranscripts((s) => !!s.has[media.path]);
  return <BinItem media={media} assets={assets} offline={offline} selected={selected || inSource} transcribed={transcribed} />;
}

/** Right-click on a bin item: acts on the selection when the item is part of it, else on the item. */
function binMenu(e: React.MouseEvent, media: MediaItem, offline: boolean, transcribed: boolean): void {
  const ui = useUi.getState();
  const ids = ui.selection.mediaIds.includes(media.id) ? ui.selection.mediaIds : [media.id];
  if (ids !== ui.selection.mediaIds) ui.select({ mediaIds: ids });
  const all = getDoc().media;
  const withSound = ids.filter((id) => all[id]?.hasAudio && !all[id]?.derived);
  const many = ids.length > 1;
  const has = useTranscripts.getState().has;
  const allDone = withSound.length > 0 && withSound.every((id) => has[all[id]!.path]);
  openContextMenu(e, [
    {
      label: `${allDone ? 'Transcribe again' : 'Transcribe'}${many ? ` ${withSound.length} files` : ''}…`,
      icon: <FileText size={14} />,
      onSelect: () => void openTranscribe(withSound),
      disabled: offline || !withSound.length,
      testId: 'menu-transcribe',
    },
    ...(!many && transcribed ? [{ label: 'Open transcript', icon: <FileText size={14} />, onSelect: () => api.shell.openTranscript(transcriptPaths(media.path).txt), testId: 'menu-open-transcript' }] : []),
    ...(!many
      ? [
          { label: 'Open in Source', icon: <MonitorPlay size={14} />, onSelect: () => useSource.getState().load(media.id), disabled: offline },
          { label: 'Show file', icon: <FolderSearch size={14} />, onSelect: () => api.shell.showItemInFolder(media.path) },
        ]
      : []),
  ]);
}

const BinItem = memo(function BinItem({ media, assets, offline, selected, transcribed }: { media: MediaItem; assets?: MediaAssets; offline: boolean; selected: boolean; transcribed: boolean }) {
  const proxy = assets?.proxy;
  const optimizing = !offline && (needsProxy(media) || assets?.originalUnplayable) && proxy?.state !== 'ready' && proxy?.state !== 'failed';
  const KindIcon = media.kind === 'audio' ? AudioLines : media.kind === 'image' ? ImageIcon : Film;

  return (
    <div
      className={`bin-item${selected ? ' selected' : ''}`}
      draggable={!offline}
      data-testid="bin-item"
      data-media-id={media.id}
      data-tip={`${media.name} — double-click to open in the Source monitor, or drag to the timeline`}
      onClick={(e) => {
        const ui = useUi.getState();
        const ids = e.ctrlKey || e.shiftKey ? [...new Set([...ui.selection.mediaIds, media.id])] : [media.id];
        ui.select({ mediaIds: ids });
      }}
      onDoubleClick={() => {
        useSource.getState().load(media.id);
        useUi.getState().set({ focus: 'source' });
      }}
      onContextMenu={(e) => binMenu(e, media, offline, transcribed)}
      onDragStart={(e) => beginDrag(e, { mediaId: media.id, inSec: 0, outSec: null, video: true, audio: true })}
      onDragEnd={endDrag}
    >
      <div className="bin-thumb">
        {assets?.poster ? <img src={assets.poster} alt="" draggable={false} /> : <KindIcon size={26} strokeWidth={1.5} />}
        <div className="bin-kind">
          <KindIcon size={12} />
        </div>
        {media.kind !== 'image' && <div className="bin-duration">{formatDuration(media.durationSec)}</div>}
        {transcribed && (
          <div className="bin-cc" data-tip="Transcribed: its .srt and .transcript.txt are next to the file" data-testid="bin-cc">
            CC
          </div>
        )}
        {optimizing && (
          <div className="bin-status" data-tip="Making a lightweight copy for smooth editing. Your export always uses the original.">
            Optimizing for editing {Math.round((proxy?.progress ?? 0) * 100)}%
            <div className="bar">
              <div style={{ width: `${Math.round((proxy?.progress ?? 0) * 100)}%` }} />
            </div>
          </div>
        )}
        {offline && <div className="bin-offline">Media offline</div>}
      </div>
      <div className="bin-name">{media.name}</div>
    </div>
  );
});
