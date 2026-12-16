import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { OriginalFileWriter, hasUnsavedFileChanges } from './file-access.js';

const main = await readFile(new URL('./main.js', import.meta.url), 'utf8');
const functionSource = name => main.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))[0];

function permissionPage({ permission = 'granted', dirty = false, disk = '原文' } = {}) {
  const doc = { id: 'one', markdown: dirty ? '未保存草稿' : '原文', fileDiskContent: '原文', fileDirty: dirty };
  const calls = { permissions: [], writes: 0, flushes: 0, loads: 0 };
  const handle = {
    requestPermission: async options => { calls.permissions.push(options.mode); return permission; },
    queryPermission: async () => 'granted',
    getFile: async () => ({ size: 100, text: async () => disk }),
    createWritable: async () => { calls.writes++; throw new Error('unexpected write'); },
  };
  const context = {
    current: () => doc, openingHistoryId: null, activeId: 'one', historyOpenVersion: 1,
    fileSaveStates: new Map([['one', { historyReadOnly: true }]]),
    fileHandles: new Map([['one', handle]]),
    fileWriters: new Map([['one', new OriginalFileWriter(handle, '原文')]]),
    histories: new Map(), OriginalFileWriter, hasUnsavedFileChanges,
    toast() {}, renderFileSaveState() {},
    loadDocument() { calls.loads++; },
    applyExternalContent(target, writer, content) { target.markdown = content.replace(/^\uFEFF/, ''); },
    flushOriginalFile: async () => { calls.flushes++; return true; },
    openHistoryDocument: () => assert.fail('write authorization must not reopen read-only history'),
    showFileConflict: () => assert.fail('unexpected conflict dialog'),
  };
  const authorize = runInNewContext(functionSource('authorizeOriginalFile') + '\nauthorizeOriginalFile', context);
  return { doc, calls, context, handle, authorize };
}

test('entering edit requests write access but never saves a recovered draft automatically', async () => {
  const setup = permissionPage({ dirty: true });
  assert.equal(await setup.authorize(false), true);
  assert.deepEqual(setup.calls.permissions, ['readwrite']);
  assert.equal(setup.doc.markdown, '未保存草稿');
  assert.equal(setup.doc.fileDirty, true);
  assert.equal(setup.calls.flushes, 0);
  assert.equal(setup.calls.writes, 0);
  assert.equal(setup.context.fileSaveStates.has('one'), false);
});

test('denied write access preserves the read connection and draft', async () => {
  const setup = permissionPage({ permission: 'denied', dirty: true });
  const writer = setup.context.fileWriters.get('one');
  assert.equal(await setup.authorize(false), false);
  assert.equal(setup.doc.markdown, '未保存草稿');
  assert.equal(setup.context.fileWriters.get('one'), writer);
  assert.equal(setup.calls.flushes, 0);
  assert.match(setup.context.fileSaveStates.get('one').error, /未获得读写授权/);
});

test('entering edit refreshes clean disk content but blocks conflicting drafts', async () => {
  const clean = permissionPage({ disk: '外部修改' });
  assert.equal(await clean.authorize(false), true);
  assert.equal(clean.doc.markdown, '外部修改');
  assert.equal(clean.calls.flushes, 0);
  const dirty = permissionPage({ dirty: true, disk: '外部修改' });
  assert.equal(await dirty.authorize(false), false);
  assert.equal(dirty.doc.markdown, '未保存草稿');
  assert.equal(dirty.calls.flushes, 0);
});

test('switching documents during permission acquisition cannot load or save the previous document', async () => {
  const setup = permissionPage();
  setup.handle.requestPermission = async () => { setup.context.current = () => ({ id: 'other' }); return 'granted'; };
  assert.equal(await setup.authorize(false), false);
  assert.equal(setup.calls.loads, 0);
  assert.equal(setup.calls.flushes, 0);
});

test('returning to the same document invalidates an earlier permission operation', async () => {
  const setup = permissionPage({ disk: '过期内容' });
  setup.handle.getFile = async () => {
    setup.context.historyOpenVersion += 2;
    return { size: 100, text: async () => '过期内容' };
  };
  assert.equal(await setup.authorize(false), false);
  assert.equal(setup.doc.markdown, '原文');
  assert.equal(setup.calls.loads, 0);
});

test('saving an unchanged connected document preserves history and never reloads its editor', async () => {
  const setup = permissionPage();
  const history = { entries: ['之前', '原文'] };
  setup.context.histories.set('one', history);
  assert.equal(await setup.authorize(), true);
  assert.equal(setup.context.histories.get('one'), history);
  assert.equal(setup.calls.loads, 0);
});

test('explicit save still requests write access and flushes the draft', async () => {
  const setup = permissionPage({ dirty: true });
  assert.equal(await setup.authorize(), true);
  assert.deepEqual(setup.calls.permissions, ['readwrite']);
  assert.equal(setup.calls.flushes, 1);
});

test('external inspection needs only read permission while saving still requires write permission', async () => {
  const modes = [];
  const handle = {
    queryPermission: async ({ mode }) => { modes.push(mode); return mode === 'read' ? 'granted' : 'denied'; },
    getFile: async () => ({ size: 100, text: async () => '最新内容' }),
  };
  const writer = new OriginalFileWriter(handle, '原文');
  assert.equal((await writer.inspectExternal()).content, '最新内容');
  await assert.rejects(writer.save('修改'), /写入授权已失效/);
  assert.deepEqual(modes, ['read', 'readwrite']);
});

test('file picker opens a document without asking for write access or saving', async () => {
  const calls = { writes: 0 };
  const handle = {
    name: '新文档.md',
    requestPermission: () => assert.fail('the picker already grants read access'),
    getFile: async () => ({ name: '新文档.md', size: 100, text: async () => '# 新文档' }),
    queryPermission: async () => 'granted',
    createWritable: async () => { calls.writes++; },
  };
  const context = {
    window: { showOpenFilePicker: async () => [handle] },
    lastOpenedHandle: null, LAST_OPENED_HANDLE_KEY: 'picker', rememberFileHandle: async () => {},
    handleRestore: Promise.resolve(), documents: [], historyStore: null,
    fileHandles: new Map(), fileWriters: new Map(), fileSaveStates: new Map(), histories: new Map(),
    crypto: { randomUUID: () => 'new' }, OriginalFileWriter, hasUnsavedFileChanges,
    loadDocument() {}, renderFileSaveState() {}, toast: message => assert.fail(message),
  };
  const open = runInNewContext(functionSource('openOriginalFile') + '\nopenOriginalFile', context);
  await open();
  assert.equal(context.documents[0].markdown, '# 新文档');
  assert.equal(context.fileSaveStates.get('new').historyReadOnly, true);
  assert.equal(calls.writes, 0);
});
