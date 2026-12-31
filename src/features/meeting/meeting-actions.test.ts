import assert from 'node:assert/strict';
import { test } from 'node:test';
import { meetingLifecycleActions, type MeetingLifecycleAction } from '../../contracts/actions.ts';
import type { MeetingPhase, MeetingSnapshot } from '../../contracts/meeting.ts';
import { createMeetingActionRunner, matchPdfPageVoiceCommand } from './meeting-actions.ts';

test('PDF voice paging matches only the two preview commands', () => {
  assert.equal(matchPdfPageVoiceCommand('上 一页。'), -1);
  assert.equal(matchPdfPageVoiceCommand('下一页！'), 1);
  for (const text of ['下一份课件', '不要下一页', '请上一页', '上一页 下一页', '第 2 页', '上一页。上一页。']) {
    assert.equal(matchPdfPageVoiceCommand(text), null, text);
  }
});

const request = (action: MeetingLifecycleAction, meetingId = 'first') => ({
  id: meetingLifecycleActions[action].id, params: { meetingId },
});

function fixture(phase: MeetingPhase) {
  let current = { id: 'first', revision: 7, phase } as MeetingSnapshot;
  const events: string[] = [];
  const runner = createMeetingActionRunner({
    readCurrent: () => current,
    async dispatch(action, meetingId, revision) {
      events.push(`dispatch:${action.action}:${meetingId}:${revision}`);
      return current.id === meetingId && current.revision === revision ? current : null;
    },
    async transitionRecording(meetingId, commit) {
      events.push('settle:' + meetingId);
      return commit();
    },
  });
  return { runner, events, update: (value: Partial<MeetingSnapshot>) => { current = { ...current, ...value }; } };
}

test('the action runner validates registered ids, exact params and current phase before executing', async () => {
  const { runner, events } = fixture('draft');
  assert.equal((await runner.run({ ...request('exit'), params: { meetingId: 'first', confirmed: true } })).status, 'rejected');
  assert.equal((await runner.run({ id: 'meeting.delete', params: { meetingId: 'first' } })).status, 'rejected');
  assert.equal((await runner.run({ id: 'meeting.preview', params: { meetingId: 'first' } })).status, 'rejected');
  assert.equal((await runner.run(request('start', 'other'))).status, 'rejected');
  assert.equal((await runner.run(request('pause'))).status, 'rejected');
  assert.deepEqual(events, []);
  assert.equal((await runner.run(request('start'))).status, 'completed');
  assert.deepEqual(events, ['dispatch:start:first:7']);
});

test('pause, end and exit settle recording while resume executes directly', async () => {
  const { runner, events, update } = fixture('running');
  assert.equal((await runner.run(request('pause'))).status, 'completed');
  update({ phase: 'paused', revision: 8 });
  assert.equal((await runner.run(request('resume'))).status, 'completed');
  assert.equal((await runner.run(request('end'))).status, 'completed');
  update({ phase: 'ended', revision: 9 });
  assert.equal((await runner.run(request('exit'))).status, 'completed');
  assert.deepEqual(events, [
    'settle:first', 'dispatch:pause:first:7', 'dispatch:resume:first:8',
    'settle:first', 'dispatch:end:first:8', 'settle:first', 'dispatch:exit:first:9',
  ]);
});

test('exit from an active meeting needs a one-use confirmation bound to its original revision', async () => {
  const { runner, events, update } = fixture('paused');
  const old = await runner.run(request('exit'));
  assert.equal(old.status, 'confirmation-required');
  assert.deepEqual(events, []);
  update({ revision: 8 });
  assert.equal((await old.confirm()).status, 'rejected');
  assert.deepEqual(events, []);

  const current = await runner.run(request('exit'));
  assert.equal(current.status, 'confirmation-required');
  assert.equal((await current.confirm()).status, 'completed');
  assert.equal((await current.confirm()).status, 'rejected');
  assert.deepEqual(events, ['settle:first', 'dispatch:exit:first:8']);

  const switched = await runner.run(request('exit'));
  assert.equal(switched.status, 'confirmation-required');
  update({ id: 'second', revision: 1 });
  assert.equal((await switched.confirm()).status, 'rejected');
  assert.equal(events.length, 2);
});

test('a draft exit cannot dispatch against a meeting that starts during recording settlement', async () => {
  let current = { id: 'first', revision: 7, phase: 'draft' } as MeetingSnapshot;
  const runner = createMeetingActionRunner({
    readCurrent: () => current,
    async dispatch() { assert.fail('stale draft exit must not dispatch'); },
    async transitionRecording(_id, commit) {
      current = { ...current, phase: 'running', revision: 8 };
      return commit();
    },
  });
  assert.equal((await runner.run(request('exit'))).status, 'rejected');
});
