import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RootResolver, PathSafetyError, isContained } from '../dist/roots.js';
import { resolveScriptPath, PowerShellError } from '../dist/powershell.js';

async function makeFixture() {
  const base = await mkdtemp(join(tmpdir(), 'hub-roots-'));
  const rootPath = join(base, 'root');
  const outside = join(base, 'outside');

  await mkdir(rootPath, { recursive: true });
  await mkdir(join(rootPath, 'nested'), { recursive: true });
  await mkdir(outside, { recursive: true });

  await writeFile(join(rootPath, 'file.txt'), 'inside');
  await writeFile(join(rootPath, 'nested', 'deep.txt'), 'deep');
  await writeFile(join(outside, 'secret.txt'), 'outside');

  const resolver = new RootResolver([
    { id: 'docs', path: rootPath, label: 'Docs', mirror: true, readOnly: false },
    { id: 'locked', path: rootPath, label: 'Locked', mirror: false, readOnly: true },
    { id: 'ghost', path: join(base, 'does-not-exist'), label: 'Ghost', mirror: false, readOnly: false },
  ]);

  return { base, rootPath, outside, resolver };
}

test('isContained requires a separator boundary', () => {
  assert.equal(isContained('/data/roots', '/data/roots'), true);
  assert.equal(isContained('/data/roots', '/data/roots/file'), true);
  // The classic prefix bug: without a separator check this returns true.
  assert.equal(isContained('/data/roots', '/data/roots-evil/file'), false);
  assert.equal(isContained('/data/roots', '/data/other'), false);
});

test('resolves paths inside the root', async (t) => {
  const { base, resolver, rootPath } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  const root = await resolver.resolve('docs');
  assert.equal(root.absolutePath, await import('node:fs/promises').then((fs) => fs.realpath(rootPath)));

  const file = await resolver.resolve('docs', 'file.txt');
  assert.match(file.absolutePath, /file\.txt$/);

  const nested = await resolver.resolve('docs', 'nested/deep.txt');
  assert.match(nested.absolutePath, /deep\.txt$/);

  // Backslash separators are accepted and normalised.
  const backslash = await resolver.resolve('docs', 'nested\\deep.txt');
  assert.equal(backslash.absolutePath, nested.absolutePath);
});

test('rejects traversal and absolute paths', async (t) => {
  const { base, resolver } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  const hostile = [
    '../outside/secret.txt',
    '..\\outside\\secret.txt',
    'nested/../../outside/secret.txt',
    '/etc/passwd',
    'C:\\Windows\\System32\\config\\SAM',
    '\\\\server\\share',
  ];

  for (const path of hostile) {
    await assert.rejects(
      () => resolver.resolve('docs', path),
      PathSafetyError,
      `expected ${path} to be rejected`,
    );
  }
});

test('rejects a symlink that escapes the root', async (t) => {
  const { base, resolver, rootPath, outside } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  // A path that is textually innocent but resolves outside the root. This is
  // the case pure string validation cannot catch.
  await symlink(join(outside, 'secret.txt'), join(rootPath, 'link.txt'));

  await assert.rejects(() => resolver.resolve('docs', 'link.txt'), PathSafetyError);
});

test('rejects a file reached through a symlinked directory', async (t) => {
  const { base, resolver, rootPath, outside } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  await symlink(outside, join(rootPath, 'escape'), 'dir');

  await assert.rejects(() => resolver.resolve('docs', 'escape/secret.txt'), PathSafetyError);
});

test('honours read-only roots for writes', async (t) => {
  const { base, resolver } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  // Reading is fine.
  await resolver.resolve('locked', 'file.txt');

  await assert.rejects(
    () => resolver.resolve('locked', 'file.txt', { forWrite: true }),
    PathSafetyError,
  );
});

test('rejects unknown and missing roots', async (t) => {
  const { base, resolver } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  await assert.rejects(() => resolver.resolve('nope'), PathSafetyError);
  await assert.rejects(() => resolver.resolve('ghost'), PathSafetyError);
});

test('allowMissing permits new files but still enforces containment', async (t) => {
  const { base, resolver, rootPath, outside } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  const created = await resolver.resolve('docs', 'nested/brand-new.txt', {
    forWrite: true,
    allowMissing: true,
  });
  assert.match(created.absolutePath, /brand-new\.txt$/);

  // A new file underneath a symlinked directory must still be refused.
  await symlink(outside, join(rootPath, 'escape'), 'dir');
  await assert.rejects(
    () => resolver.resolve('docs', 'escape/new.txt', { forWrite: true, allowMissing: true }),
    PathSafetyError,
  );
});

test('missing files are rejected unless allowMissing is set', async (t) => {
  const { base, resolver } = await makeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  await assert.rejects(() => resolver.resolve('docs', 'not-here.txt'), PathSafetyError);
});

test('script resolution refuses anything but a bare .ps1 name', () => {
  const hostile = [
    '../../../Windows/System32/calc.exe',
    'sub/dir/Script.ps1',
    'Script.ps1; calc.exe',
    'Script.exe',
    '.ps1',
    '',
  ];

  for (const name of hostile) {
    assert.throws(() => resolveScriptPath(name), PowerShellError, `expected ${name} to be rejected`);
  }
});

test('script resolution finds a real catalog script', () => {
  const resolved = resolveScriptPath('Get-SystemTelemetry.ps1');
  assert.match(resolved, /Get-SystemTelemetry\.ps1$/);
});
