import fsSync from 'node:fs';
import path from 'node:path';
import { isMarkdownFile } from './fileTree';

/**
 * Normalizes a filesystem path for reliable comparison across Windows/POSIX.
 */
export function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Extracts the first existing Markdown file path from CLI arguments, resolving
 * relative arguments against `workingDirectory` when provided (e.g. `second-instance`).
 */
export function extractMarkdownFileArg(
  argv: readonly string[],
  workingDirectory?: string,
): string | null {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) {
      continue;
    }
    if (!isMarkdownFile(arg)) {
      continue;
    }
    const resolved = workingDirectory
      ? path.resolve(workingDirectory, arg)
      : path.resolve(arg);
    try {
      if (fsSync.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      // Ignore nonexistent or inaccessible CLI file arguments.
    }
  }
  return null;
}

export type DeliverDecision = 'deliver' | 'queued' | 'duplicate';

/**
 * Tracks per-window initial/open file paths and renderer readiness so single-instance
 * launches route double-clicked files without drops or duplicate windows.
 */
export class WindowFileRegistry {
  private readonly initialFiles = new Map<number, string>();
  private readonly openFiles = new Map<number, string>();
  private readonly readyRenderers = new Set<number>();
  private readonly pendingOpenFiles = new Map<number, string[]>();

  registerWindow(webContentsId: number, initialFile?: string | null): void {
    if (initialFile) {
      const resolved = path.resolve(initialFile);
      this.initialFiles.set(webContentsId, resolved);
      this.openFiles.set(webContentsId, resolved);
    } else {
      this.initialFiles.delete(webContentsId);
      this.openFiles.delete(webContentsId);
    }
    this.readyRenderers.delete(webContentsId);
    this.pendingOpenFiles.delete(webContentsId);
  }

  setOpenFile(webContentsId: number, filePath: string | null): void {
    if (filePath) {
      this.openFiles.set(webContentsId, path.resolve(filePath));
    } else {
      this.openFiles.delete(webContentsId);
    }
  }

  getInitialFile(webContentsId: number): string | null {
    return this.initialFiles.get(webContentsId) ?? null;
  }

  getOpenFile(webContentsId: number): string | null {
    return this.openFiles.get(webContentsId) ?? null;
  }

  markRendererReady(webContentsId: number): string[] {
    this.readyRenderers.add(webContentsId);
    const queued = this.pendingOpenFiles.get(webContentsId) ?? [];
    this.pendingOpenFiles.delete(webContentsId);
    return queued;
  }

  findWindowWithFile(filePath: string, aliveIds: readonly number[]): number | null {
    const needle = normalizePathForCompare(filePath);
    for (const id of aliveIds) {
      const open = this.openFiles.get(id);
      if (open && normalizePathForCompare(open) === needle) {
        return id;
      }
    }
    return null;
  }

  findCleanUntitledWindow(
    aliveIds: readonly number[],
    dirtyIds: ReadonlySet<number>,
  ): number | null {
    for (const id of aliveIds) {
      if (!this.openFiles.has(id) && !dirtyIds.has(id)) {
        return id;
      }
    }
    return null;
  }

  queueOrDeliver(webContentsId: number, filePath: string): DeliverDecision {
    const resolved = path.resolve(filePath);
    const needle = normalizePathForCompare(resolved);
    const currentOpen = this.openFiles.get(webContentsId);
    if (currentOpen && normalizePathForCompare(currentOpen) === needle) {
      return 'duplicate';
    }

    if (this.readyRenderers.has(webContentsId)) {
      this.openFiles.set(webContentsId, resolved);
      return 'deliver';
    }

    if (!this.initialFiles.has(webContentsId)) {
      this.initialFiles.set(webContentsId, resolved);
      this.openFiles.set(webContentsId, resolved);
      return 'queued';
    }

    const queue = this.pendingOpenFiles.get(webContentsId) ?? [];
    if (queue.some((item) => normalizePathForCompare(item) === needle)) {
      return 'duplicate';
    }
    queue.push(resolved);
    this.pendingOpenFiles.set(webContentsId, queue);
    return 'queued';
  }

  unregisterWindow(webContentsId: number): void {
    this.initialFiles.delete(webContentsId);
    this.openFiles.delete(webContentsId);
    this.readyRenderers.delete(webContentsId);
    this.pendingOpenFiles.delete(webContentsId);
  }
}
