import test from 'node:test';
import assert from 'node:assert/strict';
import { installTableTools } from './table-tools.js';
import { serializeMarkdown, renderMarkdown } from './markdown.js';

// Small DOM fixture for exercising pointer and form events without a browser.
class TableTestElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.nodeType = 1; this.children = []; this.dataset = {};
    this.style = { removeProperty(key) { delete this[key === 'table-layout' ? 'tableLayout' : key]; } };
    this.listeners = new Map(); this.hidden = false; this.offsetWidth = 290; this.offsetHeight = 35;
    this.classList = { add() {}, remove() {} };
  }
  append(...nodes) { nodes.forEach(n => { n.parentElement = this; this.children.push(n); }); }
  insertBefore(node, reference) {
    node.parentElement = this;
    const index = reference ? this.children.indexOf(reference) : this.children.length;
    this.children.splice(index, 0, node);
  }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] || null; }
  get childNodes() { return this.children; }
  querySelectorAll(selector) { return this.children.flatMap(n => [...(n.tagName.toLowerCase() === selector ? [n] : []), ...n.querySelectorAll(selector)]); }
  prepend(node) { node.parentElement = this; this.children.unshift(node); }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n => n !== this); this.parentElement = null; }
  contains(node) { return this === node || this.children.some(n => n.contains(node)); }
  closest(selector) { return (selector === '.preview-scroll' ? this.className === 'preview-scroll' : this.tagName.toLowerCase() === selector) ? this : this.parentElement?.closest(selector) || null; }
  querySelector(selector) {
    if (selector.startsWith(':scope > ')) return this.children.find(n => n.tagName.toLowerCase() === selector.slice(9)) || null;
    return this.children.find(n => n.tagName.toLowerCase() === selector) || this.children.map(n => n.querySelector(selector)).find(Boolean) || null;
  }
  setAttribute() {}
  hasAttribute(name) { return name === 'data-table-reset' && !!this.resetButton; }
  addEventListener(name, listener) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(listener); }
  fire(name, properties = {}) {
    const event = { target: this, button: 0, buttons: 0, pointerId: 1, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...properties };
    for (const listener of this.listeners.get(name) || []) listener(event);
    return event;
  }
  setPointerCapture(id) { this.captured = id; }
  hasPointerCapture(id) { return this.captured === id; }
  releasePointerCapture() { this.captured = null; }
  blur() { globalThis.document.activeElement = null; this.fire('change'); }
  focus() { globalThis.document.activeElement = this; }
  set innerHTML(value) {
    if (!value.includes('data-table-width')) return;
    this.append(new TableTestElement('input'));
    for (const width of [60, 80, 100]) { const button = new TableTestElement('button'); button.dataset.tableWidth = String(width); this.append(button); }
    const reset = new TableTestElement('button'); reset.resetButton = true; this.append(reset);
  }
  get rows() {
    const collect = node => node.children.flatMap(n => n.tagName === 'TR' ? [n] : collect(n));
    return collect(this);
  }
  get cells() { return this.children; }
  getBoundingClientRect() {
    if (this.tagName === 'TABLE') {
      const width = 600 * (parseFloat(this.style.width) || 100) / 100;
      return { left: 100, right: 100 + width, top: 240, bottom: 360, width, height: 120 };
    }
    if (this.tagName === 'TH' || this.tagName === 'TD') {
      const table = this.closest('table'); const rect = table.getBoundingClientRect();
      const columns = table.querySelector(':scope > colgroup')?.children.map(n => parseFloat(n.style.width)) || [50, 50];
      const index = this.parentElement.children.indexOf(this);
      const left = rect.left + columns.slice(0, index).reduce((a, b) => a + b, 0) / 100 * rect.width;
      const width = columns[index] / 100 * rect.width;
      return { left, right: left + width, width, top: 240, bottom: 270 };
    }
    return { left: 80, right: 900, top: 150, bottom: 650, width: 820, height: 500 };
  }
}

function tableToolFixture(run) {
  const names = ['document', 'window', 'ResizeObserver', 'MutationObserver', 'requestAnimationFrame'];
  const previous = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  try {
    const document = new TableTestElement(); document.body = new TableTestElement('body'); document.activeElement = null;
    document.createElement = tag => new TableTestElement(tag);
    const window = new TableTestElement(); window.innerWidth = 1000;
    let selection = { rangeCount: 0, anchorNode: null, focusNode: null };
    window.getSelection = () => selection;
    document.createRange = () => ({
      selectNodeContents(node) { this.startContainer = node; this.endContainer = node; },
      collapse() { this.collapsed = true; this.startOffset = 0; this.endOffset = 0; },
    });
    const selectionFor = (anchorNode, focusNode = anchorNode) => ({
      rangeCount: 1, anchorNode, focusNode,
      removeAllRanges() { this.rangeCount = 0; },
      addRange(range) { this.rangeCount = 1; this.anchorNode = range.startContainer; this.focusNode = range.endContainer; this.range = range; },
    });
    Object.assign(globalThis, { document, window, ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} }, requestAnimationFrame: () => 1 });
    const scroll = new TableTestElement(); scroll.className = 'preview-scroll';
    const editor = new TableTestElement('article'); scroll.append(editor);
    const table = new TableTestElement('table'); const row = new TableTestElement('tr'); row.append(new TableTestElement('th'), new TableTestElement('th')); table.append(row); editor.append(table);
    let editable = true;
    const calls = { begins: 0, commits: [], busy: [], order: [], carets: [], snapshots: [] };
    const controller = installTableTools({ editor, canEdit: () => editable, begin: () => { calls.begins++; calls.order.push(['begin', table.rows.length, table.rows[0].cells.length]); }, commit: () => { calls.commits.push(table.dataset.tableLayout || ''); calls.order.push(['commit', table.rows.length, table.rows[0].cells.length]); calls.carets.push(selection.range); calls.snapshots.push(serializeMarkdown(editor)); }, busy: value => calls.busy.push(value) });
    const [panel, handle, insertPanel] = document.body.children;
    const select = (anchorNode, focusNode = anchorNode) => {
      editor.focus(); selection = selectionFor(anchorNode, focusNode); document.fire('selectionchange');
    };
    const start = () => { editor.fire('pointermove', { target: row.children[0], clientX: row.children[0].getBoundingClientRect().right }); handle.fire('pointerdown', { clientX: row.children[0].getBoundingClientRect().right }); };
    run({ document, editor, table, panel, handle, insertPanel, controller, calls, start, select, selection: () => selection, insert: action => insertPanel.fire('click', { target: insertPanel.children.find(button => button.dataset.tableInsert === action) }), readonly: () => { editable = false; } });
  } finally {
    names.forEach((name, index) => previous[index] ? Object.defineProperty(globalThis, name, previous[index]) : delete globalThis[name]);
  }
}

test('table width presets, manual input and reset affect only the selected table', () => tableToolFixture(({ editor, table, panel, calls, select }) => {
  select(table.rows[0].cells[0]);
  editor.fire('click', { target: table.rows[0].cells[0] });
  assert.equal(panel.hidden, false);
  panel.fire('click', { target: panel.children.find(n => n.dataset.tableWidth === '80') });
  assert.equal(table.style.width, '80%'); assert.equal(calls.commits.length, 1);
  const input = panel.querySelector('input'); input.value = '55'; input.fire('change');
  assert.equal(table.style.width, '55%'); assert.equal(calls.commits.length, 2);
  input.value = '5'; input.fire('change');
  assert.equal(table.style.width, '55%'); assert.equal(calls.commits.length, 2);
  panel.fire('click', { target: panel.children.find(n => n.resetButton) });
  assert.equal(table.dataset.tableLayout, undefined); assert.equal(table.style.width, undefined);
  assert.equal(calls.commits.length, 3);
}));

test('table width panel follows the caret into and out of the first row', () => tableToolFixture(({ editor, table, panel, select }) => {
  const bodyRow = new TableTestElement('tr');
  bodyRow.append(new TableTestElement('td'), new TableTestElement('td')); table.append(bodyRow);
  const paragraph = new TableTestElement('p'); editor.append(paragraph);
  select(bodyRow.cells[0]);
  editor.fire('click', { target: bodyRow.cells[0] });
  assert.equal(panel.hidden, true);
  const headerText = { nodeType: 3, parentElement: table.rows[0].cells[0] };
  select(headerText);
  assert.equal(panel.hidden, false);
  select(table.rows[0].cells[1]);
  assert.equal(panel.hidden, false);
  select(bodyRow.cells[1]);
  assert.equal(panel.hidden, true);
  select(headerText, bodyRow.cells[0]);
  assert.equal(panel.hidden, true);
  select(headerText);
  select(paragraph);
  assert.equal(panel.hidden, true);
}));

test('hovering column boundaries does not show the table width panel or change its target', () => tableToolFixture(({ editor, table, panel, handle, select, calls }) => {
  const otherTable = new TableTestElement('table'); const row = new TableTestElement('tr');
  row.append(new TableTestElement('th'), new TableTestElement('th')); otherTable.append(row); editor.append(otherTable);
  const hover = () => editor.fire('pointermove', { target: row.cells[0], clientX: row.cells[0].getBoundingClientRect().right });
  hover();
  assert.equal(panel.hidden, true); assert.equal(handle.hidden, false);
  select(table.rows[0].cells[0]); hover();
  assert.equal(panel.hidden, false);
  panel.fire('click', { target: panel.children.find(n => n.dataset.tableWidth === '80') });
  assert.equal(table.style.width, '80%'); assert.equal(otherTable.style.width, undefined);
  assert.equal(calls.commits.length, 1);
}));

test('editing the panel input keeps it visible and moving focus away hides it', () => tableToolFixture(({ document, editor, table, panel, select }) => {
  select(table.rows[0].cells[0]);
  const input = panel.querySelector('input'); input.focus();
  document.fire('selectionchange');
  assert.equal(panel.hidden, false);
  input.value = '65'; input.fire('change');
  assert.equal(table.style.width, '65%');
  new TableTestElement('textarea').focus(); document.fire('focusin');
  assert.equal(panel.hidden, true);
  editor.fire('click', { target: table });
  assert.equal(panel.hidden, true);
}));

test('pointer movement previews column widths and commits exactly once on release', () => tableToolFixture(({ start, handle, table, calls }) => {
  start();
  handle.fire('pointermove', { clientX: 460 });
  handle.fire('pointermove', { clientX: 520 });
  assert.deepEqual(JSON.parse(table.dataset.tableLayout).columns, [70, 30]);
  assert.equal(calls.commits.length, 0);
  handle.fire('pointerup'); handle.fire('lostpointercapture');
  assert.equal(calls.commits.length, 1);
  assert.deepEqual(calls.busy, [true, false]);
  assert.equal(table.querySelector(':scope > colgroup').children.length, 2);
}));

test('Escape, pointer cancellation and switching documents restore original layout without saving', () => {
  for (const cancel of ['escape', 'pointercancel', 'switch']) tableToolFixture(({ start, handle, table, calls, document, controller }) => {
    start(); handle.fire('pointermove', { clientX: 490 });
    if (cancel === 'escape') document.fire('keydown', { key: 'Escape' });
    if (cancel === 'pointercancel') handle.fire('pointercancel');
    if (cancel === 'switch') controller.reset();
    assert.equal(table.dataset.tableLayout, undefined);
    assert.equal(table.querySelector(':scope > colgroup'), null);
    assert.equal(calls.commits.length, 0);
    assert.deepEqual(calls.busy, [true, false]);
  });
});

test('readonly documents never show editing controls or accept resize changes', () => tableToolFixture(({ readonly, editor, table, panel, start, handle, calls }) => {
  readonly(); editor.fire('click', { target: table.rows[0].cells[0] });
  start(); handle.fire('pointermove', { clientX: 490 }); handle.fire('pointerup');
  assert.equal(panel.hidden, true); assert.equal(calls.begins, 0); assert.equal(calls.commits.length, 0);
}));

test('insert panel accepts one body cell or its text range while width panel stays first-row only', () => tableToolFixture(({ table, panel, insertPanel, select, insert, calls }) => {
  const row = new TableTestElement('tr'); row.append(new TableTestElement('td'), new TableTestElement('td')); table.append(row);
  const firstText = { nodeType: 3, parentElement: row.cells[1] };
  const lastText = { nodeType: 3, parentElement: row.cells[1] };
  select(firstText, lastText);
  assert.equal(insertPanel.hidden, false); assert.equal(panel.hidden, true);
  insert('above');
  const before = table.rows[1];
  assert.equal(table.rows[2], row); assert.equal(before.cells.length, 2);
  assert.ok(before.cells.every(cell => cell.tagName === 'TD' && cell.firstChild.tagName === 'BR'));
  select(row.cells[1]); insert('below');
  assert.equal(table.rows[2], row); assert.equal(table.rows.length, 4);
  assert.equal(calls.begins, 2); assert.equal(calls.commits.length, 2);
  assert.deepEqual(calls.order, [['begin', 2, 2], ['commit', 3, 2], ['begin', 3, 2], ['commit', 4, 2]]);
  select(row.cells[0], row.cells[1]); assert.equal(insertPanel.hidden, true);
  insert('left'); assert.equal(calls.commits.length, 2);
}));

test('header forbids insertion above and creates a first tbody data row below', () => tableToolFixture(({ table, insertPanel, select, insert, calls, selection, document, editor }) => {
  const header = table.rows[0]; const head = new TableTestElement('thead');
  header.remove(); head.append(header); table.append(head);
  header.cells[1].style.textAlign = 'right';
  select(header.cells[1]);
  assert.equal(insertPanel.children[0].disabled, true);
  insert('above'); assert.equal(calls.begins, 0);
  insert('below');
  const body = table.querySelector(':scope > tbody');
  assert.ok(body); assert.equal(table.rows[0], header); assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].cells[1].style.textAlign, 'right');
  assert.equal(selection().anchorNode, body.rows[0].cells[1]);
  assert.equal(selection().range.collapsed, true); assert.equal(selection().range.startOffset, 0);
  assert.equal(calls.carets[0], selection().range); assert.equal(document.activeElement, editor);
  assert.equal(calls.snapshots[0], '|  |  |\n| --- | ---: |\n|  |  |\n');
  assert.equal(insertPanel.parentElement, document.body); assert.equal(editor.contains(insertPanel), false);
  select(header.cells[0]); insert('below');
  assert.equal(body.rows.length, 2); assert.equal(selection().anchorNode, body.rows[0].cells[0]);
}));

test('left and right column insertion updates every row, alignment and proportional custom widths', () => {
  for (const action of ['left', 'right']) tableToolFixture(({ table, select, insert, calls, selection }) => {
    const body = new TableTestElement('tbody'); const row = new TableTestElement('tr');
    row.append(new TableTestElement('td'), new TableTestElement('td')); body.append(row); table.append(body);
    table.rows[0].cells[1].style.textAlign = 'center'; row.cells[1].style.textAlign = 'center';
    table.dataset.tableLayout = JSON.stringify({ width: 80, columns: [25, 75] }); table.style.width = '80%';
    select(row.cells[1]); insert(action);
    const index = action === 'left' ? 1 : 2;
    assert.ok(table.rows.every(current => current.cells.length === 3));
    assert.equal(table.rows[0].cells[index].tagName, 'TH'); assert.equal(row.cells[index].tagName, 'TD');
    assert.equal(row.cells[index].style.textAlign, 'center'); assert.equal(table.rows[0].cells[index].style.textAlign, 'center');
    const layout = JSON.parse(table.dataset.tableLayout);
    assert.equal(layout.width, 80); assert.equal(table.style.width, '80%'); assert.equal(table.style.tableLayout, 'fixed');
    assert.ok(Math.abs(layout.columns[index] - 100 / 3) < .0001);
    const old = layout.columns.filter((_, n) => n !== index); assert.ok(Math.abs(old[1] / old[0] - 3) < .0001);
    assert.equal(table.querySelector(':scope > colgroup').children.length, 3);
    assert.equal(selection().anchorNode, row.cells[index]); assert.equal(calls.begins, 1); assert.equal(calls.commits.length, 1);
    assert.match(calls.snapshots[0], /moye-table:/);
    assert.match(renderMarkdown(calls.snapshots[0]), /<colgroup><col[^]*<th style="text-align:center">/);
  });
});

test('automatic column widths stay automatic and retain optional table width metadata', () => {
  for (const metadata of [false, true]) tableToolFixture(({ table, select, insert }) => {
    if (metadata) { table.dataset.tableLayout = JSON.stringify({ width: 60, columns: [] }); table.style.width = '60%'; }
    select(table.rows[0].cells[0]); insert('right');
    assert.equal(table.rows[0].cells.length, 3); assert.equal(table.style.tableLayout, undefined);
    assert.equal(table.querySelector(':scope > colgroup'), null);
    assert.equal(table.dataset.tableLayout, metadata ? '{"width":60,"columns":[]}' : undefined);
    assert.equal(table.style.width, metadata ? '60%' : undefined);
  });
});

test('insert buttons retain pointer selection and support focus and native keyboard click activation', () => tableToolFixture(({ table, insertPanel, select, document, insert, calls }) => {
  select(table.rows[0].cells[0]);
  const button = insertPanel.children[3]; let prevented = false;
  insertPanel.fire('pointerdown', { target: button, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  document.fire('pointerdown', { target: button });
  button.focus(); document.fire('focusin'); document.fire('selectionchange');
  assert.equal(insertPanel.hidden, false);
  // 原生按钮将 Enter/空格转换为 click。
  insertPanel.fire('click', { target: button, detail: 0 });
  assert.equal(table.rows[0].cells.length, 3);
  insert('right'); assert.equal(table.rows[0].cells.length, 4);
  assert.equal(calls.begins, 2); assert.equal(calls.commits.length, 2);
  assert.notEqual(calls.snapshots[0], calls.snapshots[1]);
}));

test('Alt+F10 reaches insertion controls directly and Escape returns to the editor', () => tableToolFixture(({ table, select, editor, insertPanel, document, calls }) => {
  select(table.rows[0].cells[0]);
  let prevented = false;
  editor.fire('keydown', { key: 'F10', altKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, insertPanel.children[1], 'skip disabled insert-above on header');
  document.fire('focusin');
  assert.equal(insertPanel.hidden, false);
  insertPanel.fire('keydown', { key: 'Escape' });
  assert.equal(document.activeElement, editor);
  assert.equal(insertPanel.hidden, true);
  assert.equal(calls.commits.length, 0);
  editor.fire('keydown', { key: 'F10', altKey: true });
  insertPanel.fire('click', { target: document.activeElement, detail: 0 });
  assert.equal(table.rows.length, 2);
  assert.equal(calls.commits.length, 1);
}));

test('readonly, reset, detached tables and stale selections cannot insert', () => {
  for (const reason of ['readonly', 'reset', 'detached', 'selection']) tableToolFixture(({ table, select, insert, readonly, controller, calls, insertPanel, document, editor }) => {
    select(table.rows[0].cells[0]);
    if (reason === 'readonly') readonly();
    if (reason === 'reset') controller.reset();
    if (reason === 'detached') table.remove();
    if (reason === 'selection') select(table.rows[0].cells[1], table.rows[0].cells[0]);
    if (reason === 'readonly') { insertPanel.children[1].focus(); document.fire('selectionchange'); }
    insert('below');
    assert.equal(calls.begins, 0); assert.equal(calls.commits.length, 0); assert.equal(insertPanel.hidden, true);
    assert.equal(table.rows.length, 1);
  });
});
