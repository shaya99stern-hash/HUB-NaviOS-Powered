import test from 'node:test';
import assert from 'node:assert/strict';

import {
  JOB_CATALOG,
  JOB_KINDS,
  actionForState,
  buildStorageKey,
  conflictCopyName,
  getJobDefinition,
  isNativeJob,
  relativePathSchema,
  resolveMirrorState,
  rootIdSchema,
  validateJob,
} from '../dist/index.js';

test('relative path validation rejects escapes', async (t) => {
  const hostile = [
    '../secrets.txt',
    '..\\secrets.txt',
    'a/../../b',
    'a\\..\\..\\b',
    '/etc/passwd',
    '\\Windows\\System32\\config\\SAM',
    'C:\\Windows\\System32',
    'c:/Windows',
    '\\\\server\\share\\file',
    '//server/share/file',
    '\\\\?\\C:\\Windows',
    '\\\\.\\PhysicalDrive0',
    'foo/%2e%2e/bar',
    'foo/%2fbar',
    'nul',
    'COM1.txt',
    'aux/file.txt',
    'file<name>.txt',
    'pipe|name.txt',
    'trailing ',
    'trailing.',
    '',
  ];

  for (const value of hostile) {
    await t.test(`rejects ${JSON.stringify(value)}`, () => {
      assert.equal(
        relativePathSchema.safeParse(value).success,
        false,
        `expected ${JSON.stringify(value)} to be rejected`,
      );
    });
  }
});

test('relative path validation rejects control characters', () => {
  assert.equal(relativePathSchema.safeParse('a\u0000b').success, false);
  assert.equal(relativePathSchema.safeParse('a\nb').success, false);
  assert.equal(relativePathSchema.safeParse('a\u007fb').success, false);
});

test('relative path validation accepts ordinary paths', () => {
  const benign = [
    'notes.txt',
    'Projects/hub/readme.md',
    'Projects\\hub\\readme.md',
    'deep/a/b/c/d/e/file.bin',
    'file..with..dots.txt',
    'folder.name/file.txt',
    'unicode/ドキュメント.txt',
  ];

  for (const value of benign) {
    const result = relativePathSchema.safeParse(value);
    assert.equal(result.success, true, `expected ${value} to be accepted`);
  }
});

test('rootId must be a lowercase slug', () => {
  assert.equal(rootIdSchema.safeParse('documents').success, true);
  assert.equal(rootIdSchema.safeParse('my-backup_2').success, true);
  assert.equal(rootIdSchema.safeParse('Documents').success, false);
  assert.equal(rootIdSchema.safeParse('../etc').success, false);
  assert.equal(rootIdSchema.safeParse('-leading').success, false);
  assert.equal(rootIdSchema.safeParse('').success, false);
});

test('every catalog entry is internally consistent', () => {
  for (const kind of JOB_KINDS) {
    const def = JOB_CATALOG[kind];
    assert.ok(def, `${kind} missing from catalog`);
    assert.equal(def.kind, kind, `${kind} has a mismatched kind field`);
    assert.ok(def.summary.length > 0, `${kind} has no summary`);
    assert.ok(def.timeoutMs > 0, `${kind} has a non-positive timeout`);

    if (isNativeJob(kind)) {
      assert.equal(def.script, '', `${kind} is native and must not name a script`);
    } else {
      assert.match(def.script, /^[A-Za-z][A-Za-z0-9-]*\.ps1$/, `${kind} has a suspicious script name`);
    }
  }
});

test('system-risk jobs demand confirmation', () => {
  for (const kind of JOB_KINDS) {
    const def = JOB_CATALOG[kind];
    if (def.risk === 'system') {
      assert.equal(def.requiresConfirmation, true, `${kind} is system-risk but needs no confirmation`);
    }
  }
});

test('unknown job kinds are rejected', () => {
  for (const kind of ['', 'shell.exec', 'telemetry.snapshot ', null, 42, { kind: 'x' }]) {
    const result = validateJob(kind, {});
    assert.equal(result.ok, false, `expected ${JSON.stringify(kind)} to be rejected`);
  }
  assert.equal(getJobDefinition('shell.exec'), undefined);
});

test('unexpected parameters are rejected rather than ignored', () => {
  const result = validateJob('telemetry.snapshot', { command: 'calc.exe' });
  assert.equal(result.ok, false);
  assert.match(result.error, /invalid parameters/);
});

test('backup parameters reject path escapes and apply safe defaults', () => {
  const escape = validateJob('backup.run', {
    sourceRootId: 'documents',
    destRootId: 'backup',
    subPath: '../../Windows',
  });
  assert.equal(escape.ok, false);

  const ok = validateJob('backup.run', { sourceRootId: 'documents', destRootId: 'backup' });
  assert.equal(ok.ok, true);
  // Deletes default off so a sync fault cannot propagate into the backup.
  assert.equal(ok.params.mirrorDeletes, false);
  assert.equal(ok.params.encrypt, false);
  assert.deepEqual(ok.params.excludeDirs, []);
});

test('usb re-enumeration constrains scope and instance id', () => {
  assert.equal(validateJob('hardware.usb.reenumerate', { scope: 'disks' }).ok, false);
  assert.equal(
    validateJob('hardware.usb.reenumerate', { instanceId: 'USB\\VID_046D&PID_C52B; rm -rf /' }).ok,
    false,
  );

  const ok = validateJob('hardware.usb.reenumerate', {});
  assert.equal(ok.ok, true);
  assert.equal(ok.params.scope, 'hubs');
  assert.equal(ok.params.settleMs, 2000);
});

test('bounded numeric parameters are clamped by schema, not by the caller', () => {
  assert.equal(validateJob('diagnostics.cpu', { topN: 0 }).ok, false);
  assert.equal(validateJob('diagnostics.cpu', { topN: 5000 }).ok, false);
  assert.equal(validateJob('mirror.scan', { rootId: 'documents', maxDepth: 999 }).ok, false);
});

test('mirror state resolution distinguishes conflicts from fast-forwards', () => {
  assert.equal(resolveMirrorState({ localSha256: 'a', remoteSha256: 'a', syncedSha256: 'a' }), 'synced');
  assert.equal(resolveMirrorState({ localSha256: 'b', remoteSha256: 'a', syncedSha256: 'a' }), 'local_ahead');
  assert.equal(resolveMirrorState({ localSha256: 'a', remoteSha256: 'b', syncedSha256: 'a' }), 'remote_ahead');
  // Both sides moved since the last sync: never silently pick a winner.
  assert.equal(resolveMirrorState({ localSha256: 'b', remoteSha256: 'c', syncedSha256: 'a' }), 'conflict');
  assert.equal(resolveMirrorState({ localSha256: 'a', remoteSha256: null, syncedSha256: null }), 'local_only');
  assert.equal(resolveMirrorState({ localSha256: null, remoteSha256: 'a', syncedSha256: null }), 'remote_only');
  assert.equal(resolveMirrorState({ localSha256: null, remoteSha256: 'a', syncedSha256: 'a' }), 'deleted_local');
  assert.equal(resolveMirrorState({ localSha256: 'a', remoteSha256: null, syncedSha256: 'a' }), 'deleted_remote');
});

test('deletes only propagate when explicitly allowed', () => {
  assert.equal(actionForState('deleted_local', false), 'manual');
  assert.equal(actionForState('deleted_local', true), 'delete_remote');
  assert.equal(actionForState('deleted_remote', false), 'manual');
  assert.equal(actionForState('conflict', true), 'manual');
  assert.equal(actionForState('local_ahead', false), 'upload');
  assert.equal(actionForState('remote_ahead', false), 'download');
});

test('storage keys are namespaced per device and root', () => {
  assert.equal(
    buildStorageKey('dev-1', 'documents', 'a\\b\\c.txt'),
    'dev-1/documents/a/b/c.txt',
  );
  assert.equal(buildStorageKey('dev-1', 'documents', '/leading.txt'), 'dev-1/documents/leading.txt');
});

test('conflict copies keep the original extension', () => {
  const at = new Date('2026-08-17T10:30:00.000Z');
  assert.equal(conflictCopyName('report.docx', at), 'report (conflict 2026-08-17T10-30-00Z).docx');
  assert.equal(conflictCopyName('dir/report.docx', at), 'dir/report (conflict 2026-08-17T10-30-00Z).docx');
  assert.equal(conflictCopyName('LICENSE', at), 'LICENSE (conflict 2026-08-17T10-30-00Z)');
});
