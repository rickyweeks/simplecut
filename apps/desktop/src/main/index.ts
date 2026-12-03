import { existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, shell } from 'electron';
import { IMPORT_EXTENSIONS, PROJECT_EXTENSION, type MediaInfo, type MediaItem } from '@simplecut/core';
import { IPC, type ConfirmOptions, type ExportStartRequest, type FrameRequest, type LoudnessRequest, type SilenceRequest, type TranscribeFileRequest, type TranscribeRequest } from '../shared/api';
import { cancelCaptions, downloadModel, modelStatus, transcribe, transcribeFile } from './captions';
import { encoderDetector, encoderInfo } from './encoders';
import { cancelExport, grabFrame, measureLoudness, startExport } from './exporter';
import { binariesPresent, killAll } from './ffmpeg';
import { analyzeBeatsFor, colorSamples, denoisedAudio, detectSilences, prepareMedia, prober, readLut, reverseMedia } from './media';
import { registerMediaProtocol, registerSchemePrivileges } from './protocol';
import { findInFolder, projectStorage, recovery } from './storage';

app.setName('SimpleCut');
// Portable/test mode: keep caches, recovery files and settings in a custom folder.
if (process.env.SIMPLECUT_USER_DATA) app.setPath('userData', process.env.SIMPLECUT_USER_DATA);
registerSchemePrivileges();

const isDev = !app.isPackaged && !!process.env.ELECTRON_RENDERER_URL;
let win: BrowserWindow | null = null;
let allowClose = false;

/** A .scut path from the command line (Explorer double-click), if any. */
function projectArg(argv: string[]): string | null {
  const p = argv.slice(1).find((a) => a.toLowerCase().endsWith(PROJECT_EXTENSION) && existsSync(a));
  return p ?? null;
}
let launchFile = projectArg(process.argv);

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const file = projectArg(argv);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (file) win.webContents.send(IPC.appOpenFile, file);
    }
  });
}

function createWindow(): void {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1600,
    height: 960,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    backgroundColor: '#000000',
    title: 'SimpleCut',
    // The packaged .exe carries the icon; in development point at the source PNG.
    ...(app.isPackaged ? {} : { icon: join(__dirname, '..', '..', 'build', 'icon.png') }),
    // Pure black, frameless-looking title bar that keeps the native Windows controls.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#000000', symbolColor: '#d8d8d8', height: 40 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  win.once('ready-to-show', () => win?.show());
  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win?.webContents.send(IPC.appCloseRequest);
  });
  win.on('closed', () => {
    win = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win?.webContents.toggleDevTools();
    }
  });

  if (isDev) void win.loadURL(process.env.ELECTRON_RENDERER_URL!);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
}

function registerIpc(): void {
  const parent = () => win ?? undefined;
  const mediaFilter = { name: 'Video, audio and images', extensions: IMPORT_EXTENSIONS.map((e) => e.slice(1)) };
  const projectFilter = { name: 'SimpleCut project', extensions: [PROJECT_EXTENSION.slice(1)] };

  ipcMain.handle(IPC.dialogOpenMedia, async () => {
    const r = await dialog.showOpenDialog(parent()!, { title: 'Import media', properties: ['openFile', 'multiSelections'], filters: [mediaFilter] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle(IPC.dialogOpenProject, async () => {
    const r = await dialog.showOpenDialog(parent()!, { title: 'Open project', properties: ['openFile'], filters: [projectFilter] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle(IPC.dialogSaveProject, async (_e, defaultName: string) => {
    const r = await dialog.showSaveDialog(parent()!, { title: 'Save project', defaultPath: `${defaultName}${PROJECT_EXTENSION}`, filters: [projectFilter] });
    return r.canceled ? null : (r.filePath ?? null);
  });
  ipcMain.handle(IPC.dialogExportVideo, async (_e, defaultName: string) => {
    const r = await dialog.showSaveDialog(parent()!, {
      title: 'Export for YouTube',
      defaultPath: join(app.getPath('videos'), `${defaultName}.mp4`),
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
    });
    return r.canceled ? null : (r.filePath ?? null);
  });
  ipcMain.handle(IPC.dialogLocateMedia, async (_e, fileName: string) => {
    const r = await dialog.showOpenDialog(parent()!, { title: `Locate "${fileName}"`, properties: ['openFile'], filters: [mediaFilter, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle(IPC.dialogOpenLut, async () => {
    const r = await dialog.showOpenDialog(parent()!, { title: 'Import a LUT', properties: ['openFile'], filters: [{ name: 'Cube LUT', extensions: ['cube'] }] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle(IPC.dialogSaveFile, async (_e, o: { title: string; defaultName: string; filters: { name: string; extensions: string[] }[] }) => {
    const folder = /\.(png|jpe?g)$/i.test(o.defaultName) ? app.getPath('pictures') : /\.(mp3|wav)$/i.test(o.defaultName) ? app.getPath('music') : app.getPath('videos');
    const r = await dialog.showSaveDialog(parent()!, { title: o.title, defaultPath: join(folder, o.defaultName), filters: o.filters });
    return r.canceled ? null : (r.filePath ?? null);
  });
  ipcMain.handle(IPC.dialogConfirm, async (_e, o: ConfirmOptions) => {
    const r = await dialog.showMessageBox(parent()!, { type: 'question', message: o.message, detail: o.detail, buttons: o.buttons, defaultId: o.defaultId, cancelId: o.cancelId, noLink: true });
    return r.response;
  });

  ipcMain.handle(IPC.projectRead, (_e, path: string) => projectStorage.readText(path));
  ipcMain.handle(IPC.projectWrite, (_e, path: string, text: string) => projectStorage.writeText(path, text));
  ipcMain.handle(IPC.projectExists, (_e, paths: string[]) => projectStorage.exists(paths));
  ipcMain.handle(IPC.projectFindInFolder, (_e, folder: string, names: string[]) => findInFolder(folder, names));

  ipcMain.handle(IPC.recoveryWrite, (_e, id: string, text: string, meta: { name: string; projectPath: string | null }) => recovery.write(id, text, meta));
  ipcMain.handle(IPC.recoveryList, () => recovery.list());
  ipcMain.handle(IPC.recoveryRead, (_e, id: string) => recovery.read(id));
  ipcMain.handle(IPC.recoveryClear, (_e, id: string) => recovery.clear(id));

  ipcMain.handle(IPC.mediaProbe, (_e, path: string) => prober.probe(path));
  ipcMain.handle(IPC.mediaPrepare, (_e, path: string, info: MediaInfo, opts?: { forceProxy?: boolean }) => prepareMedia(path, info, opts));
  ipcMain.handle(IPC.mediaBeats, (_e, path: string) => analyzeBeatsFor(path));
  ipcMain.handle(IPC.mediaDenoise, (_e, path: string, info: MediaInfo, strength: number) => denoisedAudio(path, info, strength));
  ipcMain.handle(IPC.exportLoudness, (_e, req: LoudnessRequest) => measureLoudness(req));
  ipcMain.handle(IPC.mediaReverse, (_e, media: MediaItem, inSec: number, outSec: number) => reverseMedia(media, inSec, outSec));
  ipcMain.handle(IPC.mediaSilences, (_e, req: SilenceRequest) => detectSilences(req.path, req.startSec, req.durationSec, req.settings));
  ipcMain.handle(IPC.mediaColorSamples, (_e, path: string, times: number[]) => colorSamples(path, times));
  ipcMain.handle(IPC.mediaReadLut, (_e, path: string) => readLut(path));
  ipcMain.handle(IPC.captionsStatus, (_e, model?: string) => modelStatus(model));
  ipcMain.handle(IPC.captionsDownload, (e, model?: string) => downloadModel(model, (p) => e.sender.send(IPC.captionsProgress, p)));
  ipcMain.handle(IPC.captionsTranscribe, (e, req: TranscribeRequest) => transcribe(req, (p) => e.sender.send(IPC.captionsProgress, p)));
  ipcMain.handle(IPC.captionsTranscribeFile, (e, req: TranscribeFileRequest) => transcribeFile(req, (p) => e.sender.send(IPC.captionsProgress, p)));
  ipcMain.handle(IPC.captionsCancel, () => cancelCaptions());
  ipcMain.handle(IPC.exportFrame, (_e, req: FrameRequest) => grabFrame(req));

  ipcMain.handle(IPC.exportEncoders, () => encoderInfo());
  ipcMain.handle(IPC.exportStart, (e, req: ExportStartRequest) => startExport(req, (p) => e.sender.send(IPC.exportProgress, p)));
  ipcMain.handle(IPC.exportCancel, () => cancelExport());

  ipcMain.on(IPC.shellShowItem, (_e, path: string) => shell.showItemInFolder(path));
  // Text files only: never a way for the UI to launch programs.
  ipcMain.on(IPC.shellOpenTranscript, (_e, path: string) => {
    if (typeof path === 'string' && /\.(txt|srt)$/i.test(path)) void shell.openPath(normalize(path));
  });
  ipcMain.on(IPC.appSetTitle, (_e, title: string) => win?.setTitle(title));
  ipcMain.on(IPC.appConfirmClose, () => {
    allowClose = true;
    win?.close();
  });
  ipcMain.handle(IPC.appLaunchFile, () => {
    const f = launchFile;
    launchFile = null;
    return f;
  });
}

app.whenReady().then(() => {
  if (!primaryInstance) return;
  if (!binariesPresent()) {
    dialog.showErrorBox('SimpleCut', 'FFmpeg is missing. Run "pnpm install" (or "pnpm --filter @simplecut/desktop prepare-bin") and start again.');
    app.quit();
    return;
  }
  Menu.setApplicationMenu(null);
  registerMediaProtocol();
  registerIpc();
  createWindow();
  // Warm up hardware encoder detection so the first export or proxy doesn't wait for it.
  void encoderDetector.detect();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => killAll());
