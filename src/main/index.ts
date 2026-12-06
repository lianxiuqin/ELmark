import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path, { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  IPC_CHANNELS,
  type DiscardChoice,
  type FindResult,
  type MenuAction,
  type OpenedFile,
} from '../shared/ipc';
import {
  isMarkdownFile,
  readMarkdownFile,
  scanMarkdownTree,
  writeMarkdownFile,
} from './fileTree';
import { DocumentFileWatcher } from './fileWatcher';
import { decodeLocalAssetUrl, LOCAL_PROTOCOL_SCHEME } from './localProtocol';
import { buildCspHeader } from './csp';
import { buildAppMenuTemplate } from './menu';
import { exportWindowToPdf } from './pdfExport';
import {
  extractMarkdownFileArg,
  normalizePathForCompare,
  WindowFileRegistry,
} from './startupArgs';

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

const DEFAULT_WINDOW_STATE: WindowState = {
  width: 1200,
  height: 800,
};

protocol.registerSchemesAsPrivileged([
  {
    scheme: LOCAL_PROTOCOL_SCHEME,
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
    },
  },
]);

const isSmokeTest = process.argv.includes('--smoke-test');
const gotSingleInstanceLock = isSmokeTest ? true : app.requestSingleInstanceLock();
const initialCliFile: string | null = extractMarkdownFileArg(process.argv);
const pendingBeforeReadyFiles: string[] = [];
const windowFileRegistry = new WindowFileRegistry();
const preloadedInitialFiles = new Map<
  string,
  { promise: Promise<OpenedFile | null>; createdAt: number }
>();
const PRELOAD_TTL_MS = 15_000;
const SHOW_FAILSAFE_MS = 1500;
const dirtyWindows = new Set<number>();
const closingWindows = new Set<number>();
const windowWatchers = new Map<number, DocumentFileWatcher>();

function preloadMarkdownFile(filePath: string): void {
  const key = normalizePathForCompare(filePath);
  const existing = preloadedInitialFiles.get(key);
  if (existing && Date.now() - existing.createdAt < PRELOAD_TTL_MS) {
    return;
  }
  const promise = readMarkdownFile(filePath).catch(() => null);
  preloadedInitialFiles.set(key, { promise, createdAt: Date.now() });
}

function focusWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) {
    return;
  }
  if (win.isMinimized()) {
    win.restore();
  }
  if (!win.isVisible()) {
    win.show();
  }
  win.focus();
}

function openFileInApp(filePath: string | null): void {
  if (!app.isReady()) {
    if (filePath) {
      const normalized = normalizePathForCompare(filePath);
      const alreadyQueued = pendingBeforeReadyFiles.some(
        (item) => normalizePathForCompare(item) === normalized,
      );
      if (!alreadyQueued) {
        pendingBeforeReadyFiles.push(path.resolve(filePath));
      }
    }
    return;
  }

  const aliveWindows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  const aliveIds = aliveWindows.map((w) => w.webContents.id);

  if (filePath) {
    const resolved = path.resolve(filePath);
    const existingId = windowFileRegistry.findWindowWithFile(resolved, aliveIds);
    if (existingId !== null) {
      const existingWin = aliveWindows.find((w) => w.webContents.id === existingId);
      if (existingWin) {
        focusWindow(existingWin);
        return;
      }
    }

    const cleanId = windowFileRegistry.findCleanUntitledWindow(aliveIds, dirtyWindows);
    if (cleanId !== null) {
      const cleanWin = aliveWindows.find((w) => w.webContents.id === cleanId);
      if (cleanWin) {
        preloadMarkdownFile(resolved);
        const decision = windowFileRegistry.queueOrDeliver(cleanId, resolved);
        if (decision === 'deliver' && !cleanWin.webContents.isDestroyed()) {
          cleanWin.webContents.send(IPC_CHANNELS.APP_OPEN_FILE, resolved);
        }
        focusWindow(cleanWin);
        return;
      }
    }

    createMainWindow(resolved);
    return;
  }

  const targetWin =
    BrowserWindow.getFocusedWindow() ?? aliveWindows[0] ?? null;
  if (targetWin && !targetWin.isDestroyed()) {
    focusWindow(targetWin);
  } else {
    createMainWindow();
  }
}

function getWindowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState(): WindowState {
  try {
    const raw = fsSync.readFileSync(getWindowStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<WindowState>;
    const width = typeof parsed.width === 'number' && parsed.width >= 640 ? parsed.width : DEFAULT_WINDOW_STATE.width;
    const height = typeof parsed.height === 'number' && parsed.height >= 480 ? parsed.height : DEFAULT_WINDOW_STATE.height;

    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const displays = screen.getAllDisplays();
      const visibleOnAnyDisplay = displays.some(({ workArea }) => {
        return (
          parsed.x! < workArea.x + workArea.width &&
          parsed.x! + width > workArea.x &&
          parsed.y! < workArea.y + workArea.height &&
          parsed.y! + height > workArea.y
        );
      });
      if (visibleOnAnyDisplay) {
        return {
          width,
          height,
          x: parsed.x,
          y: parsed.y,
          isMaximized: Boolean(parsed.isMaximized),
        };
      }
    }

    return {
      width,
      height,
      isMaximized: Boolean(parsed.isMaximized),
    };
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}

function saveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) {
    return;
  }
  const bounds = win.getNormalBounds();
  const state: WindowState = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    isMaximized: win.isMaximized(),
  };
  try {
    fsSync.mkdirSync(path.dirname(getWindowStatePath()), { recursive: true });
    fsSync.writeFileSync(getWindowStatePath(), JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Non-fatal if window state persistence fails.
  }
}

async function openExternalIfSafe(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    await shell.openExternal(parsed.toString());
  }
}

function getOrCreateWatcher(webContentsId: number): DocumentFileWatcher {
  let watcher = windowWatchers.get(webContentsId);
  if (!watcher) {
    watcher = new DocumentFileWatcher();
    windowWatchers.set(webContentsId, watcher);
  }
  return watcher;
}

function dispatchMenuAction(win: BrowserWindow | null, action: MenuAction): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC_CHANNELS.MENU_ACTION, action);
    return;
  }
  if (action === 'file:new-window') {
    createMainWindow();
  }
}

function resolveWindowIcon(): Electron.NativeImage | string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          join(__dirname, '../../resources/icon.ico'),
          join(__dirname, '../../resources/icon.png'),
          join(process.resourcesPath, 'resources/icon.ico'),
        ]
      : [
          join(__dirname, '../../resources/icon.png'),
          join(__dirname, '../../resources/icon.ico'),
          join(process.resourcesPath, 'resources/icon.png'),
        ];

  for (const candidate of candidates) {
    if (!fsSync.existsSync(candidate)) {
      continue;
    }
    const img = nativeImage.createFromPath(candidate);
    if (!img.isEmpty()) {
      return img;
    }
    return candidate;
  }
  return undefined;
}

function createMainWindow(initialFile?: string | null): BrowserWindow {
  if (initialFile) {
    preloadMarkdownFile(initialFile);
  }
  const savedState = loadWindowState();
  const windowIcon = resolveWindowIcon();
  const win = new BrowserWindow({
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    minWidth: 640,
    minHeight: 480,
    show: false,
    backgroundColor: '#ffffff',
    ...(windowIcon ? { icon: windowIcon } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#333333',
      height: 38,
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const webContentsId = win.webContents.id;
  getOrCreateWatcher(webContentsId);
  windowFileRegistry.registerWindow(webContentsId, initialFile);

  let showFailsafeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearShowFailsafe = (): void => {
    if (showFailsafeTimer !== null) {
      clearTimeout(showFailsafeTimer);
      showFailsafeTimer = null;
    }
  };
  const revealWindow = (): void => {
    clearShowFailsafe();
    if (isSmokeTest || win.isDestroyed()) {
      return;
    }
    if (savedState.isMaximized) {
      win.maximize();
    }
    if (!win.isVisible()) {
      win.show();
    }
    win.focus();
  };

  win.once('ready-to-show', revealWindow);
  if (!isSmokeTest) {
    showFailsafeTimer = setTimeout(revealWindow, SHOW_FAILSAFE_MS);
  }

  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSaveState = (): void => {
    if (saveBoundsTimer !== null) {
      clearTimeout(saveBoundsTimer);
    }
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      saveWindowState(win);
    }, 200);
  };

  win.on('resize', scheduleSaveState);
  win.on('move', scheduleSaveState);
  win.on('close', (event) => {
    if (
      dirtyWindows.has(webContentsId) &&
      !win.webContents.isDestroyed() &&
      !win.webContents.isCrashed()
    ) {
      event.preventDefault();
      if (!closingWindows.has(webContentsId)) {
        closingWindows.add(webContentsId);
        win.webContents.send(IPC_CHANNELS.WINDOW_CLOSE_REQUEST);
      }
      return;
    }
    if (saveBoundsTimer !== null) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    saveWindowState(win);
  });

  win.on('closed', () => {
    clearShowFailsafe();
    if (saveBoundsTimer !== null) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    dirtyWindows.delete(webContentsId);
    closingWindows.delete(webContentsId);
    windowFileRegistry.unregisterWindow(webContentsId);
    const watcher = windowWatchers.get(webContentsId);
    if (watcher) {
      watcher.stop();
      windowWatchers.delete(webContentsId);
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalIfSafe(url);
    return { action: 'deny' };
  });

  const rendererHtmlUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).toString();

  win.webContents.on('will-navigate', (event, url) => {
    const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
    const isDevRenderer = Boolean(rendererUrl && url.startsWith(rendererUrl));
    const isLocalAppHtml =
      url === rendererHtmlUrl ||
      url.startsWith(`${rendererHtmlUrl}#`) ||
      url.startsWith(`${rendererHtmlUrl}?`);
    if (!isDevRenderer && !isLocalAppHtml) {
      event.preventDefault();
      void openExternalIfSafe(url);
    }
  });

  win.webContents.on('found-in-page', (_event, result) => {
    if (win.isDestroyed()) {
      return;
    }
    const payload: FindResult = {
      activeMatchOrdinal: result.activeMatchOrdinal,
      matches: result.matches,
      finalUpdate: result.finalUpdate,
    };
    win.webContents.send(IPC_CHANNELS.FIND_RESULT, payload);
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

function getWindowFromEvent(event: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function registerProtocolHandlers(): void {
  protocol.handle(LOCAL_PROTOCOL_SCHEME, async (request) => {
    const decodedPath = decodeLocalAssetUrl(request.url);
    if (!decodedPath) {
      return new Response('Forbidden', { status: 403 });
    }

    try {
      const stat = await fs.stat(decodedPath);
      if (!stat.isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      return await net.fetch(pathToFileURL(decodedPath).toString());
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  });
}

function registerCspHeaders(): void {
  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
  const csp = buildCspHeader(Boolean(rendererUrl));

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isAppDocument =
      details.resourceType === 'mainFrame' ||
      details.url.startsWith('file://') ||
      Boolean(rendererUrl && details.url.startsWith(rendererUrl));

    if (!isAppDocument) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }

    const responseHeaders: Record<string, string | string[]> = {
      ...(details.responseHeaders ?? {}),
    };
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') {
        delete responseHeaders[key];
      }
    }
    responseHeaders['Content-Security-Policy'] = [csp];
    callback({ responseHeaders });
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.FILE_OPEN_DIALOG, async (event) => {
    const win = getWindowFromEvent(event);
    const options: Electron.OpenDialogOptions = {
      title: '打开 Markdown 文件',
      properties: ['openFile'],
      filters: [{ name: 'Markdown 文件', extensions: ['md', 'markdown'] }],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return readMarkdownFile(result.filePaths[0]);
  });

  ipcMain.handle(IPC_CHANNELS.FILE_READ, async (_event, filePath: string) => {
    const key = normalizePathForCompare(filePath);
    const cached = preloadedInitialFiles.get(key);
    if (cached) {
      preloadedInitialFiles.delete(key);
      if (Date.now() - cached.createdAt < PRELOAD_TTL_MS) {
        const preloaded = await cached.promise;
        if (preloaded) {
          return preloaded;
        }
      }
    }
    return readMarkdownFile(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.FILE_SAVE, async (event, filePath: string, content: string) => {
    try {
      const watcher = getOrCreateWatcher(event.sender.id);
      watcher.markSelfWrite(filePath);
      await writeMarkdownFile(filePath, content);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox('保存文件失败', `无法保存“${filePath}”：\n${detail}`);
      return false;
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.FILE_SAVE_AS,
    async (event, content: string, defaultName?: string) => {
      const win = getWindowFromEvent(event);
      const options: Electron.SaveDialogOptions = {
        title: '另存为',
        defaultPath: defaultName,
        filters: [{ name: 'Markdown 文件', extensions: ['md', 'markdown'] }],
      };
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) {
        return null;
      }
      try {
        const watcher = getOrCreateWatcher(event.sender.id);
        watcher.markSelfWrite(result.filePath);
        await writeMarkdownFile(result.filePath, content);
        return result.filePath;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        dialog.showErrorBox('另存为失败', `无法保存“${result.filePath}”：\n${detail}`);
        return null;
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.FOLDER_OPEN_DIALOG, async (event) => {
    const win = getWindowFromEvent(event);
    const options: Electron.OpenDialogOptions = {
      title: '打开文件夹',
      properties: ['openDirectory'],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const dirPath = result.filePaths[0];
    const tree = await scanMarkdownTree(dirPath);
    return { dirPath, tree };
  });

  ipcMain.handle(IPC_CHANNELS.FOLDER_READ_TREE, async (_event, dirPath: string) => {
    return scanMarkdownTree(dirPath);
  });

  ipcMain.on(IPC_CHANNELS.FILE_WATCH_START, (event, filePath: string) => {
    windowFileRegistry.setOpenFile(event.sender.id, filePath);
    const watcher = getOrCreateWatcher(event.sender.id);
    watcher.watch(filePath, (changedPath) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IPC_CHANNELS.FILE_EXTERNAL_CHANGE, changedPath);
      }
    });
  });

  ipcMain.on(IPC_CHANNELS.FILE_WATCH_STOP, (event) => {
    windowFileRegistry.setOpenFile(event.sender.id, null);
    windowWatchers.get(event.sender.id)?.stop();
  });

  ipcMain.on(IPC_CHANNELS.MENU_POPUP, (event, x: number, y: number) => {
    const win = getWindowFromEvent(event);
    if (!win || win.isDestroyed()) {
      return;
    }
    const menu = Menu.buildFromTemplate(
      buildAppMenuTemplate((action) => dispatchMenuAction(win, action)),
    );
    menu.popup({
      window: win,
      x: Math.round(x),
      y: Math.round(y),
    });
  });

  ipcMain.on(
    IPC_CHANNELS.FIND_IN_PAGE,
    (event, query: string, forward = true, findNext = false) => {
      if (event.sender.isDestroyed()) {
        return;
      }
      if (!query) {
        event.sender.stopFindInPage('clearSelection');
        return;
      }
      event.sender.findInPage(query, { forward, findNext });
    },
  );

  ipcMain.on(IPC_CHANNELS.FIND_STOP, (event) => {
    if (!event.sender.isDestroyed()) {
      event.sender.stopFindInPage('clearSelection');
    }
  });

  ipcMain.handle(IPC_CHANNELS.EXPORT_PDF, async (event, suggestedBaseName: string) => {
    const win = getWindowFromEvent(event);
    if (!win || win.isDestroyed()) {
      return null;
    }
    try {
      return await exportWindowToPdf(win, suggestedBaseName, dialog);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox('导出 PDF 失败', `无法导出 PDF：\n${detail}`);
      return null;
    }
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL_URL, async (_event, url: string) => {
    await openExternalIfSafe(url);
  });

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_CONFIRM_DISCARD,
    async (event, fileName: string): Promise<DiscardChoice> => {
      const win = getWindowFromEvent(event);
      const options: Electron.MessageBoxOptions = {
        type: 'question',
        buttons: ['保存', '不保存', '取消'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
        title: '未保存的更改',
        message: `是否保存对“${fileName}”的更改？`,
      };
      const { response } = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options);
      if (response === 0) {
        return 'save';
      }
      if (response === 1) {
        return 'discard';
      }
      return 'cancel';
    },
  );

  ipcMain.on(IPC_CHANNELS.WINDOW_SET_DIRTY, (event, isDirty: boolean) => {
    if (isDirty) {
      dirtyWindows.add(event.sender.id);
    } else {
      dirtyWindows.delete(event.sender.id);
    }
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE_CONFIRM, (event, allowClose: boolean) => {
    const webContentsId = event.sender.id;
    closingWindows.delete(webContentsId);
    if (!allowClose) {
      return;
    }
    dirtyWindows.delete(webContentsId);
    const win = getWindowFromEvent(event);
    if (win && !win.isDestroyed()) {
      saveWindowState(win);
      win.destroy();
    }
  });

  ipcMain.handle(IPC_CHANNELS.APP_GET_INITIAL_FILE, (event) => {
    return windowFileRegistry.getInitialFile(event.sender.id);
  });

  ipcMain.on(IPC_CHANNELS.APP_RENDERER_READY, (event) => {
    const queuedFiles = windowFileRegistry.markRendererReady(event.sender.id);
    if (!event.sender.isDestroyed()) {
      for (const filePath of queuedFiles) {
        windowFileRegistry.setOpenFile(event.sender.id, filePath);
        preloadMarkdownFile(filePath);
        event.sender.send(IPC_CHANNELS.APP_OPEN_FILE, filePath);
      }
    }
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_NEW, () => {
    createMainWindow();
  });
}

interface SmokeCheckResult {
  hasRoot: boolean;
  hasApp: boolean;
  hasEditor: boolean;
  editorTextLength: number;
  title: string;
}

/**
 * Runs headless startup verification for `--smoke-test` without stealing focus.
 */
function attachSmokeTest(win: BrowserWindow, expectLoadedDocument: boolean): void {
  const consoleErrors: string[] = [];
  let settled = false;
  let checkTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanupTimers = (): void => {
    clearTimeout(failsafeTimer);
    if (checkTimer !== null) {
      clearTimeout(checkTimer);
      checkTimer = null;
    }
  };

  const failSmokeTest = (reason: string): void => {
    if (settled) {
      return;
    }
    settled = true;
    cleanupTimers();
    console.error(`[ELmark] smoke-test failed: ${reason}`);
    app.exit(1);
  };

  const passSmokeTest = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    cleanupTimers();
    console.log('[ELmark] smoke-test passed');
    app.exit(0);
  };

  const failsafeTimer = setTimeout(() => {
    failSmokeTest('timed out after 15000ms');
  }, 15_000);

  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) {
      consoleErrors.push(`${message} (${sourceId}:${line})`);
    }
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    failSmokeTest(`did-fail-load (${errorCode}): ${errorDescription} at ${validatedURL}`);
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    failSmokeTest(`render-process-gone: ${details.reason} (exitCode=${details.exitCode})`);
  });

  win.webContents.once('did-finish-load', () => {
    checkTimer = setTimeout(() => {
      void (async () => {
        if (settled) {
          return;
        }
        if (win.isDestroyed()) {
          failSmokeTest('window was destroyed before smoke verification');
          return;
        }
        if (consoleErrors.length > 0) {
          failSmokeTest(`renderer console error(s): ${consoleErrors.join('; ')}`);
          return;
        }

        try {
          const result = (await win.webContents.executeJavaScript(`(() => {
            const root = document.getElementById('root');
            const appEl = root ? root.querySelector('.elmark-app') : null;
            const editorEl = appEl ? appEl.querySelector('.ProseMirror') : null;
            return {
              hasRoot: Boolean(root),
              hasApp: Boolean(appEl),
              hasEditor: Boolean(editorEl),
              editorTextLength: editorEl ? (editorEl.textContent || '').trim().length : 0,
              title: document.title,
            };
          })()`)) as SmokeCheckResult;

          if (!result.hasRoot || !result.hasApp || !result.hasEditor) {
            failSmokeTest(
              `missing expected DOM nodes (hasRoot=${result.hasRoot}, hasApp=${result.hasApp}, hasEditor=${result.hasEditor})`,
            );
            return;
          }

          if (expectLoadedDocument && result.editorTextLength === 0) {
            failSmokeTest('expected initial markdown document to render non-empty editor content');
            return;
          }

          passSmokeTest();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failSmokeTest(`executeJavaScript threw: ${message}`);
        }
      })();
    }, 1200);
  });
}

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine, workingDirectory) => {
    const filePath = extractMarkdownFileArg(commandLine, workingDirectory);
    openFileInApp(filePath);
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (isMarkdownFile(filePath)) {
      openFileInApp(path.resolve(filePath));
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.elmark.desktop');
    }
    registerProtocolHandlers();
    registerCspHeaders();
    registerIpcHandlers();

    const firstFile = initialCliFile ?? pendingBeforeReadyFiles.shift() ?? null;
    const expectInitialDocument = Boolean(firstFile);
    const mainWindow = createMainWindow(firstFile);
    if (isSmokeTest) {
      attachSmokeTest(mainWindow, expectInitialDocument);
    }

    const appMenu = Menu.buildFromTemplate(
      buildAppMenuTemplate((action) =>
        dispatchMenuAction(BrowserWindow.getFocusedWindow(), action),
      ),
    );
    Menu.setApplicationMenu(appMenu);

    while (pendingBeforeReadyFiles.length > 0) {
      const extraFile = pendingBeforeReadyFiles.shift();
      if (extraFile) {
        openFileInApp(extraFile);
      }
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
