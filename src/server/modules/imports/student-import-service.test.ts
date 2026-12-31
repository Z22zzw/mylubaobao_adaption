import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { avatarForStudentId } from '../../../contracts/avatars.ts';
import type { StudentImportSheet } from '../../../contracts/students.ts';
import { createStudentStore } from './student-import-service.ts';

const sheet: StudentImportSheet = {
  id: 'sheet-1', name: '春季班',
  columns: [
    { id: 'c1', label: '姓名' },
    { id: 'c2', label: '班级' },
    { id: 'c3', label: '__proto__' },
    { id: 'c4', label: '备注' },
  ],
  rows: [
    { number: 2, values: ['同名', '不应导入', '0001', '不应导入'] },
    { number: 3, values: ['同名', '不应导入', '0002', '不应导入'] },
    { number: 4, values: ['', '未选字段有值', '', ''] },
    { number: 5, values: ['未选学生', '', '0005', ''] },
  ],
};

function open(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, store: createStudentStore(db) };
}

test('participant profile reads only current name and class from the exact student record', (t) => {
  const { store } = open(t);
  const first = store.createStudent('first', { 姓名: '同名', 备注: '仅本机', 扩展: '仅本机' });
  const second = store.createStudent('second', { 姓名: '同名', 班级: '乙班' });
  assert.deepEqual(store.readParticipantProfile(first.id), { name: '同名', className: '', avatar: avatarForStudentId(first.id) });
  assert.deepEqual(store.readParticipantProfile(second.id), { name: '同名', className: '乙班', avatar: avatarForStudentId(second.id) });
  store.patchStudent(first.id, first.revision, { 姓名: '', 班级: '甲班' });
  assert.deepEqual(store.readParticipantProfile(first.id), { name: '', className: '甲班', avatar: avatarForStudentId(first.id) });
  assert.equal(store.readParticipantProfile('missing'), null);
});

test('preview and cancellation never write student records or extension columns', (t) => {
  const { store } = open(t);
  const preview = store.stageImport('名单.csv', [sheet]);
  assert.deepEqual(store.getImport(preview.id).sheets, [sheet]);
  assert.deepEqual(store.list(1), {
    columns: [], students: [], total: 0, page: 1, pageSize: 30, rosterVersion: 0,
    fieldRoles: { name: '姓名', class: '班级' },
  });
  store.cancelImport(preview.id);
  assert.throws(() => store.getImport(preview.id), { code: 'NOT_FOUND' });
  assert.equal(store.list(1).total, 0);
});

test('abandoned previews stop being readable or committable after 24 hours', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = 1000;
  const store = createStudentStore(db, () => time);
  const expired = store.stageImport('未完成.csv', [sheet]);
  time += 24 * 60 * 60 * 1000;
  assert.throws(() => store.getImport(expired.id), { code: 'NOT_FOUND' });
  assert.throws(() => store.commitImport(expired.id, {
    sheetId: sheet.id, columnIds: ['c1'], rowNumbers: [2],
  }), { code: 'NOT_FOUND' });
  store.stageImport('新导入.csv', [sheet]);
  assert.equal(db.prepare('SELECT id FROM student_imports WHERE id = ?').get(expired.id), undefined);
  assert.equal(store.list(1).total, 0);
});

test('commit reads only selected source fields, records failures, and returns the same outcome on retry', (t) => {
  const { db, store } = open(t);
  const preview = store.stageImport('名单.xlsx', [sheet]);
  const selection = { sheetId: sheet.id, columnIds: ['c3', 'c1'], rowNumbers: [4, 3, 2] };
  const result = store.commitImport(preview.id, selection);
  // 同名同班（此处均未填班级）的两行合并为一位学生，后一行记入 duplicates。
  assert.equal(result.inserted, 1);
  assert.deepEqual(result.failures.map(failure => failure.rowNumber), [4]);
  assert.deepEqual(result.duplicates.map(item => item.rowNumber), [3]);
  assert.deepEqual(store.commitImport(preview.id, { ...selection, columnIds: ['c1', 'c3'], rowNumbers: [2, 3, 4] }), result);
  assert.throws(() => store.commitImport(preview.id, { ...selection, rowNumbers: [2] }), { code: 'IMPORT_ALREADY_COMMITTED' });
  assert.throws(() => store.getImport(preview.id), { code: 'NOT_FOUND' });
  const cleared = db.prepare('SELECT sheets, file_name, commit_fingerprint FROM student_imports WHERE id = ?').get(preview.id);
  assert.equal(cleared?.sheets, null);
  assert.equal(cleared?.file_name, null);
  assert.equal(cleared?.commit_fingerprint, createHash('sha256').update(JSON.stringify(['sheet-1', ['c1', 'c3'], [2, 3, 4]])).digest('hex'));
  const page = store.list(1);
  assert.equal(page.total, 1);
  assert.deepEqual(page.columns, ['姓名', '__proto__']);
  assert.deepEqual(page.students.map(student => student.values), [
    JSON.parse('{"姓名":"同名","__proto__":"0001"}'),
  ]);
  assert.deepEqual(page.students[0].source, { fileName: '名单.xlsx', sheetName: '春季班', rowNumber: 2 });
});

test('image imports accept only selected corrections below a known header and replay the normalized selection', (t) => {
  const { db, store } = open(t);
  const imageSheet: StudentImportSheet = {
    kind: 'image', id: 'image-1', name: '识别表格 1',
    columns: [
      { id: 'c1', label: '第 1 列' }, { id: 'c2', label: '第 2 列' }, { id: 'c3', label: '第 3 列' },
    ],
    rows: [
      { number: 1, values: ['表格标题', '', ''] },
      { number: 2, values: ['姓名', '班级', '学号'] },
      { number: 3, values: ['同名', '不选班级', '0009'] },
      { number: 4, values: ['同名', '不选班级', '0021'] },
      { number: 5, values: ['不选同学', '不选班级', '0042'] },
    ],
  };
  const preview = store.stageImport('合成名单.png', [imageSheet]);
  assert.deepEqual(store.getImport(preview.id), preview);
  const selection = { sheetId: 'image-1', columnIds: ['c3', 'c1'], rowNumbers: [4, 3] };
  const image = {
    headerRowNumber: 2,
    columnLabels: [{ columnId: 'c3', label: ' 学号 ' }, { columnId: 'c1', label: '姓名' }],
    cellEdits: [{ rowNumber: 3, columnId: 'c1', value: '校正学生' }, { rowNumber: 4, columnId: 'c3', value: ' 0022 ' }],
  };
  assert.throws(() => store.commitImport(preview.id, selection), { code: 'INVALID_SELECTION' });
  for (const invalidImage of [
    { ...image, headerRowNumber: 0 },
    { ...image, headerRowNumber: 3 },
    { ...image, columnLabels: image.columnLabels.slice(0, 1) },
    { ...image, columnLabels: [{ columnId: 'c3', label: '姓名 ' }, image.columnLabels[1]] },
    { ...image, cellEdits: [{ rowNumber: 5, columnId: 'c1', value: '未选行' }] },
    { ...image, cellEdits: [{ rowNumber: 3, columnId: 'c2', value: '未选列' }] },
    { ...image, cellEdits: [image.cellEdits[0], image.cellEdits[0]] },
  ]) {
    assert.throws(() => store.commitImport(preview.id, { ...selection, image: invalidImage }), { code: 'INVALID_SELECTION' });
  }
  const spreadsheet = store.stageImport('旧名单.csv', [{ ...imageSheet, kind: undefined }]);
  assert.throws(() => store.commitImport(spreadsheet.id, { ...selection, image }), { code: 'INVALID_SELECTION' });
  store.cancelImport(spreadsheet.id);
  assert.equal(store.list(1).total, 0);
  const result = store.commitImport(preview.id, { ...selection, image });
  assert.deepEqual(result, { inserted: 2, failures: [], duplicates: [] });
  assert.deepEqual(store.commitImport(preview.id, {
    ...selection, columnIds: [...selection.columnIds].reverse(), rowNumbers: [...selection.rowNumbers].reverse(),
    image: {
      ...image, columnLabels: [...image.columnLabels].reverse().map(column => ({ ...column, label: column.label.trim() })),
      cellEdits: [...image.cellEdits].reverse(),
    },
  }), result);
  assert.throws(() => store.commitImport(preview.id, { ...selection, image: { ...image, cellEdits: image.cellEdits.slice(1) } }),
    { code: 'IMPORT_ALREADY_COMMITTED' });
  const page = store.list(1);
  assert.equal(page.total, 2);
  assert.deepEqual(page.students.map(student => student.values), [
    { 姓名: '同名', 学号: ' 0022 ' }, { 姓名: '校正学生', 学号: '0009' },
  ]);
  assert.deepEqual(page.students.map(student => student.source), [4, 3].map(rowNumber => ({
    fileName: '合成名单.png', sheetName: '识别表格 1', rowNumber,
  })));
  assert.equal(db.prepare('SELECT sheets FROM student_imports WHERE id = ?').get(preview.id)?.sheets, null);
});

test('invalid selection is rejected without changing either the preview or the student table', (t) => {
  const { store } = open(t);
  const preview = store.stageImport('名单.csv', [sheet]);
  assert.throws(() => store.commitImport(preview.id, {
    sheetId: sheet.id, columnIds: ['c1'], rowNumbers: [2, 99],
  }), { code: 'INVALID_SELECTION' });
  assert.deepEqual(store.getImport(preview.id), preview);
  assert.equal(store.list(1).total, 0);
});

test('manual entry is idempotent and partial editing can clear a field without overwriting another', (t) => {
  const { store } = open(t);
  assert.throws(() => store.createStudent('empty', { 姓名: ' ' }), { code: 'INVALID_REQUEST' });
  const original = store.createStudent('first', { 姓名: '学生甲', 备注: '保留' });
  assert.equal(store.createStudent('first', { 备注: '保留', 姓名: '学生甲' }).id, original.id);
  assert.throws(() => store.createStudent('first', { 姓名: '另一位' }), { code: 'REQUEST_ID_REUSED' });
  const changed = store.patchStudent(original.id, original.revision, { 备注: '' });
  assert.deepEqual(changed.values, { 姓名: '学生甲', 备注: '' });
  assert.equal(changed.revision, original.revision + 1);
  assert.throws(() => store.patchStudent(original.id, original.revision, { 姓名: '不应覆盖' }), { code: 'REVISION_CONFLICT' });
  assert.deepEqual(store.list(1).students, [changed]);
});

test('a reopened database retains column labels and removed students with their import source', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mylubaobao-students-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'students.sqlite');
  const firstDb = new DatabaseSync(path);
  const first = createStudentStore(firstDb);
  const preview = first.stageImport('名单.tsv', [sheet]);
  first.commitImport(preview.id, { sheetId: sheet.id, columnIds: ['c1'], rowNumbers: [2] });
  for (let index = 0; index < 30; index++) {
    first.createStudent('request-' + index, { 姓名: '手动新增' + index, 备注: '备注', 编号: String(index) });
  }
  const second = first.list(2);
  assert.equal(second.total, 31);
  assert.equal(second.students.length, 1);
  const imported = second.students[0];
  first.removeStudent(imported.id, imported.revision);
  first.renameColumn('姓名', '姓名', '学员');
  first.removeColumn('备注', '备注');
  const version = first.list(1).rosterVersion;
  firstDb.close();

  const reopened = new DatabaseSync(path);
  t.after(() => reopened.close());
  const store = createStudentStore(reopened);
  const active = store.list(1);
  assert.equal(active.total, 30);
  assert.equal(active.students.length, 30);
  assert.deepEqual(active.columns, ['姓名', '编号']);
  assert.deepEqual(active.columnLabels, { 姓名: '学员' });
  assert.equal(active.rosterVersion, version);
  const archive = store.list(1, 'removed');
  assert.equal(archive.total, 1);
  assert.deepEqual(archive.columns, ['姓名']);
  assert.deepEqual(archive.columnLabels, { 姓名: '学员' });
  assert.equal(archive.students[0].id, imported.id);
  assert.deepEqual(archive.students[0].source, { fileName: '名单.tsv', sheetName: '春季班', rowNumber: 2 });
});

test('only a new successful import with the selected column restores its label and original data', (t) => {
  const { store } = open(t);
  const stage = (heading: string, name: string, number: string) => store.stageImport('名单.csv', [{
    id: 'sheet-1', name: '名单', columns: [{ id: 'c1', label: '姓名' }, { id: 'c2', label: heading }],
    rows: [{ number: 2, values: [name, number] }],
  }]);
  const selection = { sheetId: 'sheet-1', columnIds: ['c1', 'c2'], rowNumbers: [2] };
  const original = stage('学号', '甲', '0001');
  const result = store.commitImport(original.id, selection);
  store.renameColumn('学号', '学号', '编号');
  store.removeColumn('学号', '编号');
  assert.deepEqual(store.commitImport(original.id, selection), result);
  const unselected = stage('编号', '乙', '0002');
  assert.equal(store.commitImport(unselected.id, { ...selection, columnIds: ['c1'] }).inserted, 1);
  const empty = stage('编号', '', '');
  assert.equal(store.commitImport(empty.id, selection).inserted, 0);
  assert.deepEqual(store.list(1).columns, ['姓名']);

  const renamed = stage('编号', '丙', '0003');
  assert.equal(store.commitImport(renamed.id, selection).inserted, 1);
  assert.deepEqual(store.list(1).columnLabels, { 学号: '编号' });
  assert.deepEqual(store.list(1).students.map(student => student.values), [
    { 姓名: '丙', 学号: '0003' }, { 姓名: '乙' }, { 姓名: '甲', 学号: '0001' },
  ]);
  store.removeColumn('学号', '编号');
  const originalHeader = stage('学号', '丁', '0004');
  assert.equal(store.commitImport(originalHeader.id, selection).inserted, 1);
  const restored = store.list(1);
  assert.deepEqual(restored.columns, ['姓名', '学号']);
  assert.deepEqual(restored.columnLabels, { 学号: '编号' });
  assert.deepEqual(restored.students[0].values, { 姓名: '丁', 学号: '0004' });
});

test('each roster orders only its own saved fields across all pages, including after a fresh import', (t) => {
  const { db, store } = open(t);
  for (const name of ['姓名', '班级', '备注']) {
    db.prepare('INSERT INTO student_columns (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(name);
  }
  assert.deepEqual(store.list(1).columns, []);
  const commit = (columns: string[], selected: string[]) => {
    const preview = store.stageImport('名单.csv', [{
      id: 'sheet-1', name: '名单', columns: columns.map((label, index) => ({ id: `c${index + 1}`, label })),
      rows: [{ number: 2, values: columns.map(label => `${label}值`) }],
    }]);
    assert.equal(store.commitImport(preview.id, { sheetId: 'sheet-1', columnIds: selected, rowNumbers: [2] }).inserted, 1);
  };
  commit(['城市', '班级', '姓名', '报名渠道'], ['c3', 'c1', 'c4']);
  store.renameColumn('城市', '城市', '地区');
  for (let index = 0; index < 30; index++) store.createStudent(`manual-${index}`, { 姓名: `学生${index}` });
  const firstPage = store.list(1);
  assert.deepEqual(firstPage.columns, ['城市', '姓名', '报名渠道']);
  assert.equal(firstPage.students.length, 30);
  assert.ok(firstPage.students.every(student => !Object.hasOwn(student.values, '城市')));
  assert.deepEqual(firstPage.columnLabels, { 城市: '地区' });
  assert.deepEqual(store.clearRoster(firstPage.rosterVersion), { removed: 31 });
  assert.deepEqual(store.list(1).columns, []);
  commit(['姓名', '地区', '报名渠道'], ['c1', 'c2']);
  assert.deepEqual(store.list(1).columns, ['姓名', '城市']);
  assert.deepEqual(store.list(1, 'removed').columns, ['城市', '姓名', '报名渠道']);
  assert.deepEqual(store.list(1, 'removed').columnLabels, { 城市: '地区' });
});

test('numeric headings retain spreadsheet order after changing an imported cell', (t) => {
  const { store } = open(t);
  const preview = store.stageImport('数字列.csv', [{
    id: 'sheet-1', name: '名单', columns: [{ id: 'c1', label: '10' }, { id: 'c2', label: '2' }],
    rows: [{ number: 2, values: ['甲', '乙'] }],
  }]);
  store.commitImport(preview.id, { sheetId: 'sheet-1', columnIds: ['c1', 'c2'], rowNumbers: [2] });
  const page = store.list(1);
  assert.deepEqual(page.columns, ['10', '2']);
  const student = page.students[0];
  store.patchStudent(student.id, student.revision, { '10': '丙' });
  assert.deepEqual(store.list(1).columns, ['10', '2']);
  assert.deepEqual(store.list(1).students[0].values, { '10': '丙', '2': '乙' });
});

test('admin flag is independent of roster data and survives value edits', (t) => {
  const { store } = open(t);
  const student = store.createStudent('admin-flag-1', { 姓名: '管理员', 班级: '教师' });
  const normal = store.createStudent('admin-flag-2', { 姓名: '学生', 班级: '一班' });

  assert.equal(store.isAdmin(student.id), false);
  assert.deepEqual(store.setAdmin(student.id, true), { studentId: student.id, admin: true });
  assert.equal(store.isAdmin(student.id), true);
  assert.equal(store.isAdmin(normal.id), false);

  // 管理员标记不进入名单列，也不写进 values。
  const page = store.list(1);
  assert.equal(page.students.find(s => s.id === student.id)?.admin, true);
  assert.equal(page.students.find(s => s.id === normal.id)?.admin, undefined);
  assert.equal(page.columns.includes('admin'), false);
  assert.equal(Object.hasOwn(page.students.find(s => s.id === student.id)!.values, 'admin'), false);

  // 修改名单字段不影响管理员标记；导入新增学生也不会获得管理员权限。
  store.patchStudent(student.id, student.revision, { 姓名: '管理员改名' });
  assert.equal(store.isAdmin(student.id), true);
  const preview = store.stageImport('new.csv', [sheet]);
  store.commitImport(preview.id, { sheetId: sheet.id, columnIds: ['c1'], rowNumbers: [2] });
  assert.equal(store.list(1).students.filter(s => s.admin).length, 1);

  // 取消标记即时生效；已移出名单不能设为管理员。
  store.setAdmin(student.id, false);
  assert.equal(store.isAdmin(student.id), false);
  store.removeStudent(normal.id, normal.revision);
  assert.throws(() => store.setAdmin(normal.id, true), { code: 'STUDENT_REMOVED' });
  assert.equal(store.isAdmin(normal.id), false);
});

test('import skips duplicate identity rows and reports them in duplicates', (t) => {
  const { store } = open(t);
  const duplicated: StudentImportSheet = {
    id: 'sheet-dup', name: '重复名单',
    columns: [{ id: 'c1', label: '姓名' }, { id: 'c2', label: '班级' }],
    rows: [
      { number: 2, values: ['王小明', '三班'] },
      { number: 3, values: [' 王小明 ', '三班'] },
      { number: 4, values: ['王小明', '四班'] },
    ],
  };
  const preview = store.stageImport('重复.csv', [duplicated]);
  const result = store.commitImport(preview.id, { sheetId: duplicated.id, columnIds: ['c1', 'c2'], rowNumbers: [2, 3, 4] });
  assert.equal(result.inserted, 2);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.duplicates.map(item => item.rowNumber), [3]);
  assert.match(result.duplicates[0].message, /同名同班/);
  assert.deepEqual(store.list(1).students.map(student => student.values.姓名), ['王小明', '王小明']);
  assert.deepEqual(store.list(1).students.map(student => student.values.班级).sort(), ['三班', '四班']);
  assert.throws(() => store.createStudent('manual', { 姓名: '王小明', 班级: '三班' }), { code: 'STUDENT_DUPLICATE' });
});

test('roster projection merges duplicate legacy rows but keeps legacy ids resolvable', (t) => {
  const { db, store } = open(t);
  const insert = db.prepare('INSERT INTO students (ordinal, id, revision, values_json) VALUES (?, ?, 1, ?)');
  insert.run(1, 'legacy-1', JSON.stringify({ 姓名: '王小明', 班级: '三班' }));
  insert.run(2, 'legacy-2', JSON.stringify({ 姓名: ' 王小明 ', 班级: '三班' }));
  insert.run(3, 'other', JSON.stringify({ 姓名: '王小明', 班级: '四班' }));
  const roster = store.participantRoster();
  assert.deepEqual(roster.map(item => item.id), ['legacy-2', 'other']);
  assert.equal(roster[0].avatar, avatarForStudentId('legacy-2'));
  assert.equal(roster[1].avatar, avatarForStudentId('other'));
  // 旧 id 仍解析到代表：既有绑定不会因合并变成 404。
  assert.deepEqual(store.resolveParticipantStudent('legacy-1'), roster[0]);
  assert.deepEqual(store.readParticipantProfile('legacy-1'), {
    name: '王小明', className: '三班', avatar: avatarForStudentId('legacy-2'),
  });
  assert.equal(store.readParticipantProfile('missing'), null);
});
