import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import type { FileTreeNode, FindResult, MenuAction } from '../../shared/ipc';
import { EditorHost, type EditorHostHandle } from './components/EditorHost';
import { ExternalChangeBanner } from './components/ExternalChangeBanner';
import { FindBar } from './components/FindBar';
import { FrontmatterBar } from './components/FrontmatterBar';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { extractOutline } from './core/outline';
import { getDirName, useDocumentState } from './hooks/useDocumentState';

function getPathBaseName(targetPath: string): string {
  const trimmed = targetPath.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function isMarkdownFilename(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

function normalizePathSegments(rawPath: string): string | null {
  const driveMatch = rawPath.match(/^([a-zA-Z]:)(.*)$/);
  const collapse = (parts: string[]): string[] => {
    const stack: string[] = [];
    for (const part of parts) {
      if (!part || part === '.') {
        continue;
      }
      if (part === '..') {
        if (stack.length > 0) {
          stack.pop();
        }
        continue;
      }
      stack.push(part);
    }
    return stack;
  };

  if (driveMatch) {
    const parts = collapse(driveMatch[2].split(/[\\/]+/));
    return parts.length > 0 ? `${driveMatch[1]}\\${parts.join('\\')}` : `${driveMatch[1]}\\`;
  }
  if (rawPath.startsWith('/')) {
    const parts = collapse(rawPath.split(/[\\/]+/));
    return `/${parts.join('/')}`;
  }
  return null;
}

function resolveWikiTargetPath(target: string, documentDir: string | null): string | null {
  const trimmed = target.trim();
  if (!trimmed) {
    return null;
  }
  const lastSegment = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const hasExtension = /\.[^./\\]+$/.test(lastSegment);
  const withExt = hasExtension ? trimmed : `${trimmed}.md`;

  if (/^[a-zA-Z]:[\\/]/.test(withExt) || withExt.startsWith('/')) {
    return normalizePathSegments(withExt);
  }
  if (!documentDir) {
    return null;
  }
  const trimmedDir = documentDir.trim();
  if (/^[a-zA-Z]:([\\/]|$)/.test(trimmedDir)) {
    return normalizePathSegments(`${trimmedDir}\\${withExt}`);
  }
  if (trimmedDir.startsWith('/')) {
    return normalizePathSegments(`${trimmedDir}/${withExt}`);
  }
  return null;
}

function isSameDocumentPath(a: string | null, b: string | null): boolean {
  if (!a || !b) {
    return false;
  }
  const normA = (normalizePathSegments(a) ?? a).replace(/\\/g, '/');
  const normB = (normalizePathSegments(b) ?? b).replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normA) || /^[a-zA-Z]:\//.test(normB)) {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

/**
 * Root ELmark application shell integrating titlebar, sidebar, dual-mode editor,
 * find bar, external-change banner, keyboard shortcuts, and drag-and-drop.
 */
export function App() {
  const api = window.elmark;
  const editorHostRef = useRef<EditorHostHandle | null>(null);
  const doc = useDocumentState(api, {
    getLiveWysiwygMarkdown: () => editorHostRef.current?.getMarkdown() ?? null,
  });
  const loadedInitialFileRef = useRef<string | null>(null);
  const pendingFolderDirRef = useRef<string | null>(null);
  const pendingWikiHeadingRef = useRef<string | null>(null);

  const [sidebarVisible, setSidebarVisible] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<'files' | 'outline'>('files');
  const [folderName, setFolderName] = useState<string | null>(null);
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);

  const [findVisible, setFindVisible] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findResult, setFindResult] = useState<FindResult | null>(null);

  const modeRef = useRef(doc.mode);
  modeRef.current = doc.mode;

  const sidebarVisibleRef = useRef(sidebarVisible);
  sidebarVisibleRef.current = sidebarVisible;

  const fileNameRef = useRef(doc.fileName);
  fileNameRef.current = doc.fileName;

  const findVisibleRef = useRef(findVisible);
  findVisibleRef.current = findVisible;

  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;

  const {
    openFilePath,
    openFileDialog,
    openNew,
    saveFile,
    saveFileAs,
    confirmDiscardIfDirty,
    toggleMode,
    markExternalChange,
  } = doc;

  const outline = useMemo(() => extractOutline(doc.body), [doc.body]);

  const loadFolderTree = useCallback(
    async (dirPath: string) => {
      try {
        const nodes = await api.readFolderTree(dirPath);
        setFolderName(getPathBaseName(dirPath));
        setTree(nodes);
      } catch {
        // Ignore unavailable directory when loading initial file's parent tree.
      }
    },
    [api],
  );

  const handleOpenFolder = useCallback(async () => {
    try {
      const result = await api.openFolderDialog();
      if (!result) {
        return;
      }
      pendingFolderDirRef.current = null;
      setFolderName(getPathBaseName(result.dirPath));
      setTree(result.tree);
      setSidebarVisible(true);
      setSidebarTab('files');
    } catch {
      // Ignore folder open errors cleanly without unhandled promise rejection.
    }
  }, [api]);

  const openFileWithDeferredTree = useCallback(
    async (targetPath: string) => {
      const opened = await openFilePath(targetPath);
      if (!opened) {
        return false;
      }
      const parentDir = getDirName(targetPath);
      if (parentDir) {
        if (sidebarVisibleRef.current) {
          pendingFolderDirRef.current = null;
          void loadFolderTree(parentDir);
        } else {
          pendingFolderDirRef.current = parentDir;
        }
      }
      return true;
    },
    [loadFolderTree, openFilePath],
  );

  const handleOpenWikiLink = useCallback(
    async (target: string, heading?: string) => {
      const cleanHeading = heading?.trim() || undefined;
      if (!target.trim()) {
        if (cleanHeading) {
          editorHostRef.current?.scrollToHeading(cleanHeading);
        }
        return;
      }

      const resolvedPath = resolveWikiTargetPath(target, doc.dirPath);
      if (!resolvedPath) {
        return;
      }

      if (isSameDocumentPath(resolvedPath, doc.filePath)) {
        if (cleanHeading) {
          editorHostRef.current?.scrollToHeading(cleanHeading);
        }
        return;
      }

      pendingWikiHeadingRef.current = cleanHeading ?? null;
      const opened = await openFileWithDeferredTree(resolvedPath);
      if (!opened) {
        pendingWikiHeadingRef.current = null;
      }
    },
    [doc.dirPath, doc.filePath, openFileWithDeferredTree],
  );

  const handleExportPdf = useCallback(async () => {
    const suggested =
      fileNameRef.current.replace(/\.(md|markdown)$/i, '') || 'untitled';
    try {
      await api.exportPdf(suggested);
    } catch {
      // Main process displays error dialog; avoid unhandled promise rejection.
    }
  }, [api]);

  const runFind = useCallback(
    (query: string, forward: boolean, findNext: boolean) => {
      if (!query) {
        api.stopFindInPage();
        setFindResult(null);
        return;
      }
      if (modeRef.current === 'source') {
        const res = editorHostRef.current?.findInSource(query, forward, findNext) ?? {
          activeMatchOrdinal: 0,
          matches: 0,
          finalUpdate: true,
        };
        setFindResult(res);
      } else {
        api.findInPage(query, forward, findNext);
      }
    },
    [api],
  );

  const openFindBar = useCallback(() => {
    setFindVisible(true);
    if (findQueryRef.current) {
      requestAnimationFrame(() => {
        runFind(findQueryRef.current, true, false);
      });
    }
  }, [runFind]);

  const closeFindBar = useCallback(() => {
    setFindVisible(false);
    api.stopFindInPage();
    setFindResult(null);
  }, [api]);

  const handleFindQueryChange = useCallback(
    (nextQuery: string) => {
      setFindQuery(nextQuery);
      runFind(nextQuery, true, false);
    },
    [runFind],
  );

  const handleFindStep = useCallback(
    (forward: boolean) => {
      if (!findQueryRef.current) {
        return;
      }
      runFind(findQueryRef.current, forward, true);
    },
    [runFind],
  );

  // Load initial file passed via CLI / file association on mount.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const initialPath = await api.getInitialFile();
        if (cancelled || !initialPath || loadedInitialFileRef.current === initialPath) {
          return;
        }
        loadedInitialFileRef.current = initialPath;
        const opened = await openFilePath(initialPath);
        if (!opened || cancelled) {
          return;
        }
        const parentDir = getDirName(initialPath);
        if (parentDir) {
          if (sidebarVisibleRef.current) {
            pendingFolderDirRef.current = null;
            await loadFolderTree(parentDir);
          } else {
            pendingFolderDirRef.current = parentDir;
          }
        }
      } catch {
        // Leave clean untitled document if initial file startup fails.
      }
    })();
    return () => {
      cancelled = true;
    };
    // Run once on initial mount (safe under React StrictMode double-effect).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load deferred parent folder tree only when sidebar is opened.
  useEffect(() => {
    if (!sidebarVisible || !pendingFolderDirRef.current) {
      return;
    }
    const dir = pendingFolderDirRef.current;
    pendingFolderDirRef.current = null;
    void loadFolderTree(dir);
  }, [loadFolderTree, sidebarVisible]);

  // Re-run active search when switching between WYSIWYG and Source modes.
  useEffect(() => {
    if (!findVisibleRef.current || !findQueryRef.current) {
      return;
    }
    if (doc.mode === 'source') {
      api.stopFindInPage();
    }
    const rafId = requestAnimationFrame(() => {
      runFind(findQueryRef.current, true, false);
    });
    return () => cancelAnimationFrame(rafId);
  }, [api, doc.mode, runFind]);

  // Reset active outline heading when switching documents.
  useEffect(() => {
    setActiveHeadingIndex(0);
  }, [doc.filePath]);

  // Scroll to deferred wiki-link heading after newly opened document renders.
  useEffect(() => {
    const pendingHeading = pendingWikiHeadingRef.current;
    if (!pendingHeading) {
      return;
    }
    pendingWikiHeadingRef.current = null;
    editorHostRef.current?.scrollToHeading(pendingHeading);
  }, [doc.filePath, doc.body]);

  // Sync window title and main-process dirty state.
  useEffect(() => {
    document.title = `${doc.fileName}${doc.isDirty ? ' *' : ''} — ELmark`;
    api.setWindowDirty?.(doc.isDirty);
  }, [api, doc.fileName, doc.isDirty]);

  // Handle native window close confirmation when dirty (without silent beforeunload lockup).
  useEffect(() => {
    if (!api.onCloseRequest) {
      return;
    }
    let closeInFlight = false;
    return api.onCloseRequest(() => {
      if (closeInFlight) {
        return;
      }
      closeInFlight = true;
      void (async () => {
        try {
          const allowed = await confirmDiscardIfDirty();
          api.confirmClose?.(allowed);
        } catch {
          api.confirmClose?.(false);
        } finally {
          closeInFlight = false;
        }
      })();
    });
  }, [api, confirmDiscardIfDirty]);

  // Subscribe to native menu actions, external file changes, and Chromium find results.
  useEffect(() => {
    const unsubMenu = api.onMenuAction((action: MenuAction) => {
      switch (action) {
        case 'file:new':
          void openNew();
          break;
        case 'file:open':
          void openFileDialog();
          break;
        case 'file:open-folder':
          void handleOpenFolder();
          break;
        case 'file:save':
          void saveFile();
          break;
        case 'file:save-as':
          void saveFileAs();
          break;
        case 'file:new-window':
          api.newWindow();
          break;
        case 'file:export-pdf':
          void handleExportPdf();
          break;
        case 'insert:table':
          editorHostRef.current?.insertTable();
          break;
        case 'insert:mermaid':
          editorHostRef.current?.insertMermaid();
          break;
        case 'view:toggle-sidebar':
          setSidebarVisible((prev) => !prev);
          break;
        case 'view:toggle-source':
          toggleMode();
          break;
        case 'edit:find':
          openFindBar();
          break;
      }
    });

    const unsubExternal = api.onExternalFileChange(() => {
      markExternalChange();
    });

    const unsubFind = api.onFindResult((res) => {
      if (modeRef.current === 'wysiwyg') {
        setFindResult(res);
      }
    });

    const unsubOpenFile = api.onOpenFile?.((filePath) => {
      void openFileWithDeferredTree(filePath);
    });

    return () => {
      unsubMenu();
      unsubExternal();
      unsubFind();
      unsubOpenFile?.();
    };
  }, [
    api,
    handleExportPdf,
    handleOpenFolder,
    markExternalChange,
    openFileDialog,
    openFileWithDeferredTree,
    openFindBar,
    openNew,
    saveFile,
    saveFileAs,
    toggleMode,
  ]);

  // Global keyboard shortcuts.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey) {
        return;
      }

      if (event.key === 'Escape' && findVisibleRef.current) {
        event.preventDefault();
        closeFindBar();
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      if (!mod) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        if (event.shiftKey) {
          void saveFileAs();
        } else {
          void saveFile();
        }
      } else if (key === 'o') {
        event.preventDefault();
        if (event.shiftKey) {
          void handleOpenFolder();
        } else {
          void openFileDialog();
        }
      } else if (key === 'n') {
        event.preventDefault();
        if (event.shiftKey) {
          api.newWindow();
        } else {
          void openNew();
        }
      } else if (event.key === '/' || event.code === 'Slash') {
        event.preventDefault();
        toggleMode();
      } else if (key === 'l' && event.shiftKey) {
        event.preventDefault();
        setSidebarVisible((prev) => !prev);
      } else if (key === 'f' && !event.shiftKey) {
        event.preventDefault();
        openFindBar();
      } else if (key === 'e' && !event.shiftKey) {
        event.preventDefault();
        void handleExportPdf();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    api,
    closeFindBar,
    handleExportPdf,
    handleOpenFolder,
    openFileDialog,
    openFindBar,
    openNew,
    saveFile,
    saveFileAs,
    toggleMode,
  ]);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) {
      return;
    }
    event.preventDefault();

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!isMarkdownFilename(file.name)) {
        continue;
      }
      const droppedPath =
        api.getPathForFile?.(file) || (file as File & { path?: string }).path;
      if (droppedPath) {
        void doc.openFilePath(droppedPath);
      }
      break;
    }
  };

  return (
    <div
      className="elmark-app"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <TitleBar
        fileName={doc.fileName}
        isDirty={doc.isDirty}
        isSourceMode={doc.mode === 'source'}
        sidebarVisible={sidebarVisible}
        onOpenMenu={(x, y) => api.popupMenu(x, y)}
        onToggleSidebar={() => setSidebarVisible((prev) => !prev)}
      />

      <div className="elmark-workspace">
        <Sidebar
          visible={sidebarVisible}
          activeTab={sidebarTab}
          onTabChange={setSidebarTab}
          folderName={folderName}
          tree={tree}
          activeFilePath={doc.filePath}
          outline={outline}
          activeHeadingIndex={activeHeadingIndex}
          onOpenFolder={() => void handleOpenFolder()}
          onSelectFile={(filePath) => void doc.openFilePath(filePath)}
          onSelectHeading={(index) => {
            setActiveHeadingIndex(index);
            editorHostRef.current?.scrollToHeadingIndex(index);
          }}
        />

        <main className="elmark-main">
          <ExternalChangeBanner
            visible={doc.externalChangePending}
            onReload={() => void doc.reloadFromDisk()}
            onIgnore={doc.ignoreExternalChange}
          />

          <FindBar
            visible={findVisible}
            query={findQuery}
            result={findResult}
            onQueryChange={handleFindQueryChange}
            onNext={() => handleFindStep(true)}
            onPrev={() => handleFindStep(false)}
            onClose={closeFindBar}
          />

          <EditorHost
            ref={editorHostRef}
            mode={doc.mode}
            body={doc.body}
            fullRawMarkdown={doc.getFullRawMarkdown()}
            documentDir={doc.dirPath}
            onBodyChange={doc.updateBody}
            onDirtyHint={doc.markDirty}
            onSourceChange={doc.updateFromSource}
            onActiveHeadingChange={setActiveHeadingIndex}
            onOpenExternalUrl={(url) => void api.openExternalUrl(url)}
            onOpenWikiLink={(target, heading) => void handleOpenWikiLink(target, heading)}
            headerSlot={
              doc.mode === 'wysiwyg' ? (
                <FrontmatterBar
                  key={doc.filePath ?? 'untitled'}
                  frontmatter={doc.frontmatter}
                  onEditInSource={() => doc.setMode('source')}
                />
              ) : null
            }
          />
        </main>
      </div>
    </div>
  );
}
