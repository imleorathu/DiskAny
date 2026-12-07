import { packager } from '@electron/packager';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');

// Load optional gitignored .env.build if present
const envBuildPath = resolve(root, '.env.build');
if (existsSync(envBuildPath)) {
  const lines = (await readFile(envBuildPath, 'utf8')).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

const manifest = JSON.parse(await readFile(resolve(root, 'package.json')));
const checksums = JSON.parse(await readFile(resolve(root, 'node_modules/electron/checksums.json')));
const platforms = (process.env.PLATFORMS ?? 'win32,linux').split(',');
const arch = process.env.ARCH ?? 'x64';
for (const platform of platforms) if (!['win32', 'linux', 'darwin'].includes(platform)) throw new Error('Unsupported platform.');
if (!['x64', 'arm64'].includes(arch)) throw new Error('Use x64 or arm64.');

const bundledConfigPath = resolve(root, 'desktop/deskany-config.json');
const relayUrl = (process.env.DESKANY_RELAY_URL ?? '').trim();
const accessKey = process.env.DESKANY_ACCESS_KEY ?? '';
let wroteBundledConfig = false;

if (relayUrl) {
  await writeFile(bundledConfigPath, JSON.stringify({ relayEndpoint: relayUrl, accessKey }), { mode: 0o600 });
  wroteBundledConfig = true;
}

try {
  await Promise.all(platforms.map(async platform => {
    const paths = await packager({
      dir: resolve(root, 'desktop'),
      out: resolve(root, 'dist'),
      name: 'Deskany',
      executableName: 'deskany',
      platform,
      arch,
      electronVersion: manifest.devDependencies.electron,
      download: { checksums, downloadOptions: { signal: AbortSignal.timeout(180_000) } },
      ...(process.env.ELECTRON_ZIP_DIR ? { electronZipDir: resolve(process.env.ELECTRON_ZIP_DIR) } : {}),
      appBundleId: 'com.deskany.desktop',
      appVersion: '0.2.0',
      overwrite: true,
      asar: true,
      prune: true,
      ...(platform === 'darwin' ? { extendInfo: { NSLocalNetworkUsageDescription: 'Connect to your Deskany relay.', NSScreenCaptureUsageDescription: 'Share the display you approve.' } } : {})
    });
    for (const p of paths) {
      const name = basename(p);
      if (platform === 'linux') {
        await exec('tar', ['-czf', resolve(root, 'dist', `${name}.tar.gz`), '-C', resolve(root, 'dist'), name]);
      } else if (process.platform === 'win32') {
        await exec('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${p.replaceAll("'", "''")}' -DestinationPath '${resolve(root, 'dist', `${name}.zip`).replaceAll("'", "''")}' -Force`]);
      } else {
        const archive = resolve(root, 'dist', `${name}.zip`);
        await rm(archive, { force: true });
        await exec('zip', ['-qr', archive, name], { cwd: resolve(root, 'dist') });
      }
      console.log(`Packaged ${platform}/${arch}: ${p}`);
    }
  }));
} finally {
  if (wroteBundledConfig) {
    await rm(bundledConfigPath, { force: true });
  }
}
