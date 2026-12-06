const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function findCachedRcedit(archName) {
  const exeName = archName === 'ia32' ? 'rcedit-ia32.exe' : 'rcedit-x64.exe';
  const localBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'rcedit.exe');
  if (fs.existsSync(localBin)) {
    return localBin;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return null;
  }

  const cacheDir = path.join(localAppData, 'electron-builder', 'Cache', 'winCodeSign');
  if (!fs.existsSync(cacheDir)) {
    return null;
  }

  const entries = fs.readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const dirName of entries) {
    const candidate = path.join(cacheDir, dirName, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Embeds `build/icon.ico` and Windows version strings into the packaged `ELmark.exe`
 * even when `win.signAndEditExecutable` is disabled to avoid winCodeSign symlink extraction issues.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') {
    return;
  }

  const projectDir = context.packager.projectDir;
  const iconPath = path.resolve(projectDir, 'build', 'icon.ico');
  if (!fs.existsSync(iconPath)) {
    throw new Error(`afterPack: missing icon file at ${iconPath}`);
  }

  const productFilename = context.packager.appInfo.productFilename;
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  if (!fs.existsSync(exePath)) {
    throw new Error(`afterPack: missing packaged executable at ${exePath}`);
  }

  const archName = context.arch === 0 ? 'ia32' : 'x64';
  const rceditPath = findCachedRcedit(archName);
  if (!rceditPath) {
    throw new Error(`afterPack: could not locate rcedit executable (${archName})`);
  }

  const version = context.packager.appInfo.version || '0.1.0';
  execFileSync(
    rceditPath,
    [
      exePath,
      '--set-icon',
      iconPath,
      '--set-file-version',
      version,
      '--set-product-version',
      version,
      '--set-version-string',
      'ProductName',
      productFilename,
      '--set-version-string',
      'FileDescription',
      'ELmark Markdown Editor',
      '--set-version-string',
      'InternalName',
      productFilename,
      '--set-version-string',
      'OriginalFilename',
      `${productFilename}.exe`,
    ],
    { stdio: 'inherit' },
  );
};
