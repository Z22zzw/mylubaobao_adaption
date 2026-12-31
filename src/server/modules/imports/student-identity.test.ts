import assert from 'node:assert/strict';
import test from 'node:test';
import {
  avatarAssets, avatarForKey, avatarForStudentId, avatarHash, avatarSrc, isAvatarAsset,
} from '../../../contracts/avatars.ts';
import {
  compareRosterPriority, groupByRosterIdentity, identityKey, identityKeyOrNull, normalizeClass, normalizeName,
} from './student-identity.ts';

test('身份比较：全角/多余空白归一到同一个身份键，空姓名不参与合并', () => {
  assert.equal(normalizeName('  张　三  '), '张 三');
  assert.equal(normalizeClass(' 一班\t二组 '), '一班 二组');
  assert.equal(identityKey(' 张 三 ', '　一班　'), identityKey('张 三', '一班'));
  assert.equal(identityKey('张三', '一班') === identityKey('张三', '二班'), false, '同名不同班不算同一人');
  assert.equal(identityKeyOrNull('  ', '一班'), null, '空姓名没有身份键');
  assert.equal(identityKeyOrNull('张三', ''), '张三\u001f');
});

test('名单去重：同身份合并为一位，代表按管理员 → revision 高 → 新导入优先', () => {
  const rows = [
    { id: 'a', name: '张三', className: '一班', admin: false, revision: 1, ordinal: 1 },
    { id: 'b', name: ' 张三 ', className: '一班 ', admin: false, revision: 3, ordinal: 2 },
    { id: 'c', name: '张三', className: '二班', admin: false, revision: 1, ordinal: 3 },
    { id: 'd', name: '张三', className: '一班', admin: true, revision: 1, ordinal: 4 },
  ];
  const groups = groupByRosterIdentity(rows, row => row);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, identityKey('张三', '一班'));
  assert.deepEqual(groups[0].members.map(row => row.id).sort(), ['a', 'b', 'd']);
  assert.equal(groups[0].representative.id, 'd', '管理员优先于更高 revision');
  assert.equal(groups[1].representative.id, 'c', '同名不同班保留为独立学生');

  const noAdmin = groupByRosterIdentity(rows.filter(row => row.id !== 'd'), row => row);
  assert.equal(noAdmin[0].representative.id, 'b', '无管理员时 revision 高者优先');
  const sameRevision = groupByRosterIdentity([
    { id: 'x', name: '李四', className: '', admin: false, revision: 2, ordinal: 1 },
    { id: 'y', name: '李四', className: '', admin: false, revision: 2, ordinal: 9 },
  ], row => row);
  assert.equal(sameRevision[0].representative.id, 'y', '同 revision 时新导入（ordinal 大）优先');
  assert.equal(compareRosterPriority(rows[0], rows[1]) > 0, true);
});

test('空姓名行各自成组，不互相合并', () => {
  const groups = groupByRosterIdentity([
    { id: 'n1', name: '', className: '一班', admin: false, revision: 1, ordinal: 1 },
    { id: 'n2', name: '  ', className: '一班', admin: false, revision: 1, ordinal: 2 },
  ], row => row);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, null);
});

test('头像分配：同一学生 id / 姓名跨端稳定，结果限定在 8 位学生头像内', () => {
  assert.deepEqual([...avatarAssets].sort(), ['bot', 'student-1', 'student-2', 'student-3', 'student-4', 'student-5', 'student-6', 'student-7', 'student-8']);
  assert.equal(avatarAssets.length, 9);
  assert.equal(isAvatarAsset('bot'), true);
  assert.equal(isAvatarAsset('student-8'), true);
  assert.equal(isAvatarAsset('student-9'), false);
  assert.equal(isAvatarAsset(undefined), false);
  assert.equal(avatarHash('张三'), avatarHash(' 张三 '), '裁剪首尾空白后哈希一致');
  assert.equal(avatarForKey('张三'), avatarForKey('张三'));
  assert.equal(avatarForKey(''), 'student-1');
  for (const id of ['p-1', 'p-2', 'student-a', '6f0c8a8e-0000-4000-8000-000000000000']) {
    assert.match(avatarForStudentId(id), /^student-[1-8]$/);
  }
  assert.equal(avatarSrc('bot'), '/avatars/bot-128.webp');
  assert.equal(avatarSrc('student-3', 256), '/avatars/student-3-256.webp');
});
