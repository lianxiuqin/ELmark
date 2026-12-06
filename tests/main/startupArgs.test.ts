import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_TREE_DEPTH, scanMarkdownTree } from '../../src/main/fileTree';
import {
  extractMarkdownFileArg,
  WindowFileRegistry,
} from '../../src/main/startupArgs';

describe('extractMarkdownFileArg', () => {
  it('extracts existing markdown files, skips flags/non-md args, and resolves against workingDirectory', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'elmark-cli-'));
    const mdFile = path.join(tmp, 'note.md');
    const txtFile = path.join(tmp, 'ignore.txt');
    await fs.writeFile(mdFile, '# Hello');
    await fs.writeFile(txtFile, 'plain');

    try {
      expect(
        extractMarkdownFileArg(['ELmark.exe', '--allow-file-access', 'ignore.txt', 'note.md'], tmp),
      ).toBe(path.resolve(mdFile));

      expect(
        extractMarkdownFileArg(['ELmark.exe', 'missing.md'], tmp),
      ).toBeNull();

      expect(
        extractMarkdownFileArg(['ELmark.exe', '--smoke-test'], tmp),
      ).toBeNull();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('WindowFileRegistry', () => {
  it('deduplicates already-open files, routes into clean untitled windows, and flushes queued files on ready', () => {
    const registry = new WindowFileRegistry();

    // Window 1 opens untitled
    registry.registerWindow(1, null);
    expect(registry.findCleanUntitledWindow([1], new Set())).toBe(1);

    // Double-click arrives before renderer 1 is ready -> sets initialFile
    expect(registry.queueOrDeliver(1, 'E:\\docs\\a.md')).toBe('queued');
    expect(registry.getInitialFile(1)).toBe(path.resolve('E:\\docs\\a.md'));

    // Duplicate double-click of same file before ready -> ignored as duplicate
    expect(registry.queueOrDeliver(1, 'E:\\docs\\a.md')).toBe('duplicate');
    expect(registry.findWindowWithFile('E:\\docs\\a.md', [1])).toBe(1);

    // A second distinct file queued before renderer 1 is ready -> flushed on markRendererReady
    expect(registry.queueOrDeliver(1, 'E:\\docs\\b.md')).toBe('queued');
    expect(registry.markRendererReady(1)).toEqual([path.resolve('E:\\docs\\b.md')]);

    // Subsequent file routing when renderer is ready -> deliver immediately
    expect(registry.queueOrDeliver(1, 'E:\\docs\\c.md')).toBe('deliver');
    expect(registry.findWindowWithFile('E:\\docs\\c.md', [1])).toBe(1);

    // Dirty untitled window is not reused as clean untitled
    registry.registerWindow(2, null);
    expect(registry.findCleanUntitledWindow([2], new Set([2]))).toBeNull();
    expect(registry.findCleanUntitledWindow([2], new Set())).toBe(2);

    // Cleanup on window close
    registry.unregisterWindow(1);
    expect(registry.findWindowWithFile('E:\\docs\\c.md', [1])).toBeNull();
  });
});

describe('scanMarkdownTree bounds', () => {
  it('stops recursion past MAX_TREE_DEPTH and skips hidden dot-directories', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'elmark-depth-'));
    let deepDir = tmp;
    for (let i = 0; i <= MAX_TREE_DEPTH + 2; i += 1) {
      deepDir = path.join(deepDir, `d${i}`);
    }
    await fs.mkdir(deepDir, { recursive: true });
    await fs.writeFile(path.join(deepDir, 'too-deep.md'), '# deep');

    const hiddenDir = path.join(tmp, '.hidden-cache');
    await fs.mkdir(hiddenDir, { recursive: true });
    await fs.writeFile(path.join(hiddenDir, 'ignored.md'), '# hidden');

    const topFile = path.join(tmp, 'root.md');
    await fs.writeFile(topFile, '# root');

    try {
      const tree = await scanMarkdownTree(tmp);
      expect(tree.map((n) => n.name)).toEqual(['root.md']);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
