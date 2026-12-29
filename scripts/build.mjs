// Builds dist/extension, which Chrome loads unpacked. The native host and plugin are plain Python.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --test builds a separate copy with the test-only _debug hooks; the release build has none.
const test = process.argv.includes('--test');
const ext = path.join(root, 'dist', test ? 'extension-test' : 'extension');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.rmSync(ext, { recursive: true, force: true });
fs.mkdirSync(path.join(ext, 'ui'), { recursive: true });
fs.mkdirSync(path.join(ext, 'content'), { recursive: true });

const common = { bundle: true, sourcemap: false, logLevel: 'warning', legalComments: 'inline', target: 'chrome125', charset: 'utf8', define: { __HB_TEST__: String(test) }, minifySyntax: true, loader: { '.svg': 'text', '.css': 'text' } };
const build = (source, out, format = 'iife') => esbuild.build({ ...common, entryPoints: [path.join(root, 'extension/src', source)], outfile: path.join(ext, out), format, platform: 'browser' });

await Promise.all([
  build('background/main.ts', 'background.js', 'esm'),
  ...['page-agent', 'indicator'].map(name => build(`content/${name}.ts`, `content/${name}.js`)),
  ...['panel', 'approval', 'blocked', 'settings'].map(name => build(`ui/${name}.ts`, `ui/${name}.js`)),
]);

for (const file of fs.readdirSync(path.join(root, 'extension/src/ui'))) {
  if (file.endsWith('.html') || file.endsWith('.css'))
    fs.copyFileSync(path.join(root, 'extension/src/ui', file), path.join(ext, 'ui', file));
}
fs.cpSync(path.join(root, 'extension/icons'), path.join(ext, 'icons'), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
manifest.version = pkg.version;
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`built ${path.relative(root, ext)} (v${pkg.version})`);
