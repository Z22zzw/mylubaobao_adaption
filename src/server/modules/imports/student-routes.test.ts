import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { avatarForStudentId } from '../../../contracts/avatars.ts';
import { createStudentStore } from './student-import-service.ts';
import { registerStudentRoutes } from './student-routes.ts';

test('the HTTP workflow commits selected CSV data and reports the latest student on an edit conflict', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify({ bodyLimit: 4096 });
  app.register(async scope => registerStudentRoutes(scope, createStudentStore(db)));
  t.after(async () => {
    await app.close();
    db.close();
  });

  const staged = await app.inject({
    method: 'POST', url: '/api/imports',
    headers: { 'content-type': 'application/octet-stream', 'x-import-name': encodeURIComponent('虚构学生.csv') },
    payload: Buffer.from('姓名,班级,__proto__\n测试学生,不导入,0001\n'),
  });
  assert.equal(staged.statusCode, 201, staged.body);
  const preview = staged.json();
  const sheet = preview.sheets[0];
  assert.equal(preview.fileName, '虚构学生.csv');
  assert.equal((await app.inject('/api/students')).json().total, 0);
  const selected = sheet.columns.filter((column: { label: string }) => column.label !== '班级');
  const committed = await app.inject({
    method: 'POST', url: '/api/imports/' + preview.id + '/commit',
    payload: { sheetId: sheet.id, columnIds: selected.map((column: { id: string }) => column.id), rowNumbers: [2] },
  });
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual(committed.json(), { inserted: 1, failures: [], duplicates: [] });
  const response = await app.inject('/api/students?page=1');
  assert.equal(response.headers['cache-control'], 'no-store');
  const original = response.json().students[0];
  assert.deepEqual(original.values, JSON.parse('{"姓名":"测试学生","__proto__":"0001"}'));

  const url = '/api/students/' + original.id;
  const edit = await app.inject({
    method: 'PATCH', url, headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ expectedRevision: original.revision, values: JSON.parse('{"__proto__":""}') }),
  });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal(Object.getOwnPropertyDescriptor(edit.json().values, '__proto__')?.value, '');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const conflict = await app.inject({
    method: 'PATCH', url, payload: { expectedRevision: original.revision, values: { 姓名: '旧值' } },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'REVISION_CONFLICT');
  assert.deepEqual(conflict.json().current, edit.json());
});

test('image commit parses only declared correction fields and keeps the preview after invalid input', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  store.createStudent('initial', { 姓名: '学生甲' });
  store.renameColumn('姓名', '姓名', '学员');
  const preview = store.stageImport('识别预览.png', [{
    kind: 'image', id: 'image-1', name: '识别表 1', columns: [{ id: 'c1', label: '第 1 列' }],
    rows: [{ number: 1, values: ['姓名'] }, { number: 2, values: ['原始'] }],
  }]);
  const url = `/api/imports/${preview.id}/commit`;
  const selection = { sheetId: 'image-1', columnIds: ['c1'], rowNumbers: [2] };
  const image = {
    headerRowNumber: 1, columnLabels: [{ columnId: 'c1', label: '学员' }],
    cellEdits: [{ rowNumber: 2, columnId: 'c1', value: '已校正' }],
  };
  const commit = (correction: unknown) => app.inject({ method: 'POST', url, payload: { ...selection, image: correction } });
  const invalid = await commit({ ...image, cellEdits: [{ ...image.cellEdits[0], unexpected: true }] });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_REQUEST');
  assert.deepEqual((await app.inject(`/api/imports/${preview.id}`)).json(), preview);
  assert.equal(store.list(1).total, 1);
  const saved = await commit(image);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(store.list(1).students[0].values.姓名, '已校正');
});

test('renaming a column preserves student data and rejects stale or duplicate titles', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  const student = store.createStudent('original', { 姓名: '学生甲', 班级: '甲班', 备注: '', 学号: '0001' });
  const archived = store.createStudent('archived', { 姓名: '学生乙' });
  store.removeStudent(archived.id, archived.revision);
  const rename = (column: string, expectedLabel: string, label: string) => app.inject({
    method: 'PATCH', url: '/api/students/columns', payload: { column, expectedLabel, label },
  });
  const saved = await rename('姓名', '姓名', ' 学员 ');
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), { column: '姓名', label: '学员' });
  assert.equal((await rename('班级', '班级', ' 组别 ')).statusCode, 200);
  const stale = await rename('姓名', '姓名', '同学');
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().code, 'COLUMN_LABEL_STALE');
  for (const title of ['学员', '班级', '学号']) {
    const duplicate = await rename('备注', '备注', title);
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json().code, 'COLUMN_LABEL_CONFLICT');
  }
  assert.equal((await rename('不存在的字段', '不存在的字段', '新表头')).statusCode, 404);
  assert.equal((await rename('姓名', '学员', '  ')).statusCode, 400);
  assert.equal((await rename('学号', '学号', '编号')).statusCode, 200);
  const current = (await app.inject('/api/students')).json();
  assert.deepEqual(current.columns, ['姓名', '班级', '备注', '学号']);
  assert.deepEqual(current.columnLabels, { 姓名: '学员', 班级: '组别', 学号: '编号' });
  assert.deepEqual((await app.inject('/api/students?view=removed')).json().columnLabels, { 姓名: '学员' });
  assert.deepEqual(current.students, [student]);
  assert.deepEqual(store.readParticipantProfile(student.id), { name: '学生甲', className: '甲班', avatar: avatarForStudentId(student.id) });
  assert.equal((await rename('姓名', '学员', '姓名')).statusCode, 200);
  assert.equal((await rename('班级', '组别', '班级')).statusCode, 200);
  assert.equal((await rename('学号', '编号', '学号')).statusCode, 200);
  assert.equal(Object.hasOwn((await app.inject('/api/students')).json(), 'columnLabels'), false);
});

test('CSV imports accept original and renamed headers but reject two selections targeting one field', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  const archived = store.createStudent('initial', { 姓名: '初始记录' });
  store.removeStudent(archived.id, archived.revision);
  const rename = await app.inject({
    method: 'PATCH', url: '/api/students/columns', payload: { column: '姓名', expectedLabel: '姓名', label: '学员' },
  });
  assert.equal(rename.statusCode, 200, rename.body);
  const stage = async (csv: string) => {
    const response = await app.inject({
      method: 'POST', url: '/api/imports',
      headers: { 'content-type': 'application/octet-stream', 'x-import-name': 'students.csv' },
      payload: Buffer.from(csv),
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<{ id: string; sheets: { id: string }[] }>();
  };
  const commit = (preview: Awaited<ReturnType<typeof stage>>, columnIds: string[]) => app.inject({
    method: 'POST', url: `/api/imports/${preview.id}/commit`,
    payload: { sheetId: preview.sheets[0].id, columnIds, rowNumbers: [2] },
  });
  const original = await stage('姓名\n学生甲\n');
  assert.equal((await commit(original, ['column-1'])).statusCode, 200);
  const renamed = await stage('学员\n学生乙\n');
  assert.equal((await commit(renamed, ['column-1'])).statusCode, 200);
  const ambiguous = await stage('姓名,学员\n不导入,学生丙\n');
  const rejected = await commit(ambiguous, ['column-1', 'column-2']);
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.equal(rejected.json().code, 'INVALID_SELECTION');
  assert.equal(store.list(1).total, 2);
  assert.equal((await commit(ambiguous, ['column-2'])).statusCode, 200);
  assert.deepEqual(store.list(1).students.map(student => student.values), [
    { 姓名: '学生丙' }, { 姓名: '学生乙' }, { 姓名: '学生甲' },
  ]);
  assert.deepEqual(store.list(1).columns, ['姓名']);
  const manualAlias = await app.inject({ method: 'POST', url: '/api/students', payload: { requestId: 'alias', values: { 学员: '重复键' } } });
  assert.equal(manualAlias.statusCode, 409, manualAlias.body);
  assert.equal(store.list(1).total, 3);
});

test('removing a column hides it from the current roster and rejects stale writes without changing the archive', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  const values = { 姓名: '学生甲', 班级: '甲班', 备注: '观察', 学号: '0001' };
  const student = store.createStudent('original', values);
  const archive = store.createStudent('past', { 姓名: '学生乙', 学号: '0002' });
  store.removeStudent(archive.id, archive.revision);
  store.renameColumn('姓名', '姓名', '学员');
  store.renameColumn('学号', '学号', '编号');
  const remove = (column: string, expectedLabel: string) => app.inject({
    method: 'DELETE', url: '/api/students/columns', payload: { column, expectedLabel },
  });
  const stale = await remove('学号', '学号');
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().code, 'COLUMN_LABEL_STALE');
  assert.equal((await remove('学号', '编号')).statusCode, 204);
  assert.equal((await remove('学号', '编号')).statusCode, 204);
  assert.equal((await remove('备注', '备注')).statusCode, 204);
  assert.equal((await remove('姓名', '学员')).statusCode, 204);
  const blockedName = await app.inject({ method: 'POST', url: '/api/students', payload: { requestId: 'stale-name', values: { 姓名: '迟到新增' } } });
  assert.equal(blockedName.statusCode, 409, blockedName.body);
  assert.equal((await remove('班级', '班级')).statusCode, 204);
  const current = (await app.inject('/api/students')).json();
  assert.deepEqual(current.columns, []);
  assert.equal(Object.hasOwn(current, 'columnLabels'), false);
  const history = (await app.inject('/api/students?view=removed')).json();
  assert.deepEqual(history.columns, ['姓名', '学号']);
  assert.deepEqual(history.columnLabels, { 姓名: '学员', 学号: '编号' });
  assert.deepEqual(history.students, [archive]);
  assert.deepEqual(store.readParticipantProfile(student.id), { name: '学生甲', className: '甲班', avatar: avatarForStudentId(student.id) });

  for (const route of [
    { method: 'PATCH' as const, url: `/api/students/${student.id}`, payload: { expectedRevision: student.revision, values: { 班级: '丙班', 学号: '错误' } } },
    { method: 'POST' as const, url: '/api/students', payload: { requestId: 'new', values } },
    { method: 'PATCH' as const, url: '/api/students/columns', payload: { column: '学号', expectedLabel: '编号', label: '错误' } },
  ]) {
    const blocked = await app.inject(route);
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().code, 'COLUMN_REMOVED');
  }
  const replay = await app.inject({ method: 'POST', url: '/api/students', payload: { requestId: 'original', values } });
  assert.equal(replay.statusCode, 201, replay.body);
  assert.deepEqual(replay.json(), student);
  assert.deepEqual((await app.inject('/api/students')).json(), current);
  const bootstrap = await app.inject({ method: 'POST', url: '/api/students', payload: { requestId: 'bootstrap', values: { 姓名: '新生' } } });
  assert.equal(bootstrap.statusCode, 201, bootstrap.body);
  assert.deepEqual(bootstrap.json().values, { 姓名: '新生' });
  const afterBootstrap = (await app.inject('/api/students')).json();
  assert.equal(afterBootstrap.total, 2);
  assert.deepEqual(afterBootstrap.columns, []);
  assert.deepEqual(store.readParticipantProfile(bootstrap.json().id), { name: '新生', className: '', avatar: avatarForStudentId(bootstrap.json().id) });
});

test('removing a student checks the active revision and retains the original archive row', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  const original = store.createStudent('original', { 姓名: '学生甲' });
  const other = store.createStudent('other', { 姓名: '学生乙' });
  const updated = store.patchStudent(original.id, original.revision, { 班级: '甲班' });
  const url = `/api/students/${original.id}`;
  const remove = (expectedRevision: number) => app.inject({ method: 'DELETE', url, payload: { expectedRevision } });
  const activeBefore = (await app.inject('/api/students')).json();
  const conflict = await remove(original.revision);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json().code, 'REVISION_CONFLICT');
  assert.deepEqual(conflict.json().current, updated);
  assert.equal((await remove(updated.revision)).statusCode, 204);
  assert.equal((await remove(updated.revision)).statusCode, 204);

  const active = (await app.inject('/api/students?page=1&view=current')).json();
  const archive = (await app.inject('/api/students?view=removed')).json();
  assert.deepEqual(active.students, [other]);
  assert.equal(active.total, 1);
  assert.ok(Number.isSafeInteger(active.rosterVersion) && active.rosterVersion > activeBefore.rosterVersion);
  assert.deepEqual(archive.students, [updated]);
  assert.equal(archive.total, 1);
  assert.equal(archive.rosterVersion, active.rosterVersion);
  assert.equal((await app.inject('/api/students?view=all')).statusCode, 400);
  assert.equal(store.readParticipantProfile(original.id), null);
  const lateEdit = await app.inject({ method: 'PATCH', url, payload: { expectedRevision: updated.revision, values: { 姓名: '迟到修改' } } });
  assert.equal(lateEdit.statusCode, 409, lateEdit.body);
  assert.equal(lateEdit.json().code, 'STUDENT_REMOVED');
  assert.deepEqual(store.createStudent('original', { 姓名: '学生甲' }), updated);
  assert.equal((await app.inject('/api/students')).json().total, 1);
});

test('clearing a roster with a stale confirmation keeps the new import and every earlier student', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });
  for (let index = 0; index < 31; index++) store.createStudent(`request-${index}`, { 姓名: `学生 ${index}` });
  const clear = (expectedRosterVersion: number) => app.inject({
    method: 'DELETE', url: '/api/students', payload: { expectedRosterVersion },
  });
  const before = (await app.inject('/api/students?page=2')).json();
  const stagedResponse = await app.inject({
    method: 'POST', url: '/api/imports',
    headers: { 'content-type': 'application/octet-stream', 'x-import-name': encodeURIComponent('新名单.csv') },
    payload: Buffer.from('姓名,班级\n新同学,甲班\n'),
  });
  assert.equal(stagedResponse.statusCode, 201, stagedResponse.body);
  const preview = stagedResponse.json();
  const sourceSheet = preview.sheets[0];
  const commit = () => app.inject({
    method: 'POST', url: `/api/imports/${preview.id}/commit`,
    payload: { sheetId: sourceSheet.id, columnIds: [sourceSheet.columns[0].id], rowNumbers: [2] },
  });
  assert.equal((await commit()).statusCode, 200);
  const stale = await clear(before.rosterVersion);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().code, 'ROSTER_CONFLICT');
  const current = (await app.inject('/api/students?page=2')).json();
  assert.equal(current.total, 32);
  assert.equal((await app.inject('/api/students?view=removed')).json().total, 0);

  const cleared = await clear(current.rosterVersion);
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.deepEqual(cleared.json(), { removed: 32 });
  assert.deepEqual((await commit()).json(), { inserted: 1, failures: [], duplicates: [] });
  const empty = (await app.inject('/api/students')).json();
  assert.equal(empty.total, 0);
  assert.deepEqual((await clear(empty.rosterVersion)).json(), { removed: 0 });
  const pageTwo = (await app.inject('/api/students?page=2&view=removed')).json();
  assert.equal(pageTwo.total, 32);
  assert.deepEqual(pageTwo.students.map((student: { values: Record<string, string> }) => student.values.姓名), ['学生 1', '学生 0']);
  assert.equal((await app.inject('/api/students?view=removed')).json().students[0].source.fileName, '新名单.csv');
});

test('removed columns no longer block renaming and field roles drive participant names', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });

  const first = store.createStudent('first', { 姓名: '旧姓名', 列D: '学生甲', 班级: '甲班' });
  const second = store.createStudent('second', { 姓名: '占位', 列D: '学生乙', 班级: '乙班' });
  // 复现现场：旧的「姓名」列已移出，真实姓名落在「列D」，显示表头被改成「学生姓名」。
  store.renameColumn('列D', '列D', '学生姓名');
  const label = store.removeColumn('姓名', '姓名');
  void label;

  const rename = await app.inject({
    method: 'PATCH', url: '/api/students/columns',
    payload: { column: '列D', expectedLabel: '学生姓名', label: '姓名' },
  });
  assert.equal(rename.statusCode, 200, rename.body);

  // 未指定角色时回退到旧的「姓名」字段，历史名单照常可读。
  const before = store.participantRoster();
  assert.deepEqual(before.map(row => row.name), ['旧姓名', '占位']);

  const setRoles = await app.inject({
    method: 'PATCH', url: '/api/students/field-roles',
    payload: { name: '列D', class: '班级' },
  });
  assert.equal(setRoles.statusCode, 200, setRoles.body);
  assert.deepEqual(setRoles.json(), { name: '列D', class: '班级' });

  const after = store.participantRoster();
  assert.deepEqual(after.map(row => row.name), ['学生甲', '学生乙']);
  assert.deepEqual(after.map(row => row.className), ['甲班', '乙班']);
  assert.deepEqual(store.readParticipantProfile(second.id), { name: '学生乙', className: '乙班', avatar: avatarForStudentId(second.id) });
  const listing = (await app.inject('/api/students')).json();
  assert.deepEqual(listing.fieldRoles, { name: '列D', class: '班级' });

  const invalid = await app.inject({
    method: 'PATCH', url: '/api/students/field-roles',
    payload: { name: '姓名', class: '班级' },
  });
  assert.equal(invalid.statusCode, 409, invalid.body);
  assert.equal(invalid.json().code, 'COLUMN_REMOVED');
  assert.deepEqual(store.fieldRoles(), { name: '列D', class: '班级' });
  assert.deepEqual(store.readParticipantProfile(first.id), { name: '学生甲', className: '甲班', avatar: avatarForStudentId(first.id) });
});

test('a roster with only a name column can set the name role without a class column', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const store = createStudentStore(db);
  app.register(async scope => registerStudentRoutes(scope, store));
  t.after(async () => {
    await app.close();
    db.close();
  });

  // 现场名单：只有一列真实姓名「列D」，显示表头被改成「学生姓名」；
  // 没有班级列。默认角色（姓名/班级）都不在当前名单里。
  store.createStudent('first', { 姓名: '', 列D: '潘毅' });
  store.createStudent('second', { 姓名: '', 列D: '沈泽琪' });
  store.renameColumn('列D', '列D', '学生姓名');
  store.removeColumn('姓名', '姓名');

  // 用户在姓名列下拉选「学生姓名」（值=列D），班级列留空（空字符串=不指定）。
  const setRoles = await app.inject({
    method: 'PATCH', url: '/api/students/field-roles',
    payload: { name: '列D', class: '' },
  });
  assert.equal(setRoles.statusCode, 200, setRoles.body);
  assert.deepEqual(setRoles.json(), { name: '列D', class: '班级' });

  // 姓名按角色读到真实值；班级没有对应列，回退后读到空。
  assert.deepEqual(store.participantRoster().map(row => row.name), ['潘毅', '沈泽琪']);
  assert.deepEqual(store.participantRoster().map(row => row.className), ['', '']);
  assert.deepEqual(store.fieldRoles(), { name: '列D', class: '班级' });

  // 已经写入的角色可以被显式清空，回退到默认字段且不报错。
  const cleared = await app.inject({
    method: 'PATCH', url: '/api/students/field-roles',
    payload: { name: '', class: '' },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.deepEqual(store.fieldRoles(), { name: '姓名', class: '班级' });

  // 非空的无效列仍被拒绝，避免写入不存在的字段。
  const invalid = await app.inject({
    method: 'PATCH', url: '/api/students/field-roles',
    payload: { name: '不存在的列', class: '' },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);
  assert.equal(invalid.json().code, 'INVALID_REQUEST');
});
