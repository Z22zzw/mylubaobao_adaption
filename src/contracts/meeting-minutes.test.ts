import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInstantSummary, isConclusionText, minutesNarrativeText, minutesSpeechText, phaseQuoteDuplicated, sectionPoints, type MeetingMinutesVersion, type MinutesSummary } from './meeting-minutes.ts';

test('明确决议可作为金句', () => {
  assert.equal(isConclusionText('本次评审决定 V2 版本下周三发布'), true);
  assert.equal(isConclusionText('会议最终确定采用新方案'), true);
  assert.equal(isConclusionText('大家一致同意通过'), true);
});

test('讨论、提议与待确认不作为金句', () => {
  assert.equal(isConclusionText('我们讨论一下字幕延迟的问题'), false);
  assert.equal(isConclusionText('这个方案待确认'), false);
  assert.equal(isConclusionText('时间尚未确认，下次再议'), false);
  assert.equal(isConclusionText('建议延后再定'), false);
});

const version: MeetingMinutesVersion = {
  text: '- 讨论字幕\n- 决定上线',
  kind: 'final', revision: 1, updatedAt: 1,
  coverage: { segmentCount: 2, firstSegmentId: 'a', lastSegmentId: 'b', startMs: 0, endMs: 2000 },
  transcriptIncomplete: false,
  sections: [
    { id: 'discussion', items: ['讨论了字幕延迟', '讨论了设备切换'] },
    { id: 'decision', items: ['决定上线新字幕'] },
  ],
};

test('未生成成文总结时按分区秒级生成结构化骨架', () => {
  const summary = buildInstantSummary(version);
  assert.ok(summary);
  assert.equal(summary.sections.length, 2);
  assert.deepEqual(summary.sections.map(section => section.id), ['discussion', 'decision']);
  assert.equal(summary.sections[0].paragraphs[0], '讨论了字幕延迟；讨论了设备切换。');
  assert.equal(summary.generatedAt, 1);
});

test('结构化骨架逐条给出观点，不再把多条拼成一段流水账', () => {
  const summary = buildInstantSummary(version)!;
  assert.deepEqual(summary.sections[0].points, [
    { claim: '讨论了字幕延迟' }, { claim: '讨论了设备切换' },
  ]);
  assert.deepEqual(summary.sections[1].points, [{ claim: '决定上线新字幕' }]);
});

test('旧数据只有 paragraphs 时按段落回退为观点，渲染层结构统一', () => {
  const legacy = { ...version, summary: {
    overview: '会议围绕字幕优化展开。',
    sections: [{ id: 'decision' as const, paragraphs: ['决定上线新字幕'] }],
    generatedAt: 2,
  } };
  const points = sectionPoints(legacy.summary!.sections[0]);
  assert.deepEqual(points, [{ claim: '决定上线新字幕' }]);
});

test('观点与支撑连成自然口语句，不用换行硬断', () => {
  const summary = {
    overview: '', generatedAt: 1,
    sections: [{ id: 'decision' as const, paragraphs: [], points: [
      { claim: '决定上线新字幕', detail: '下周三由张三完成验收' },
    ] }],
  };
  const text = minutesSpeechText(summary);
  assert.equal(text, '决议，决定上线新字幕，下周三由张三完成验收。');
  assert.ok(!text.includes('\n'));
});

test('朗读文本连成自然口语句，不用换行硬断', () => {
  const summary = buildInstantSummary(version)!;
  const text = minutesSpeechText(summary);
  assert.equal(text, '讨论要点，讨论了字幕延迟，讨论了设备切换。决议，决定上线新字幕。');
  assert.ok(!text.includes('\n'));
});

test('阶段回顾与课堂原话同一句只出现一次', () => {
  const summary: MinutesSummary = {
    overview: '', sections: [], generatedAt: 1,
    title: '异分母分数加减法必须通分统一单位',
    keyPoints: ['先通分再计算'],
    phases: [{
      sequence: 1, startMs: 71835, endMs: 739675, title: '异分母分数加减法步骤',
      conclusion: '先通分统一单位，再计算并约分。',
      points: [{ at: '02:28', text: '分数单位不同不能直接相加。' }],
      quote: '单位就不同，不能直接把分子相加。', quoteAt: '02:28',
    }],
    quotes: [{ text: '单位就不同，不能直接把分子相加', at: '02:28' }],
  };
  assert.equal(phaseQuoteDuplicated(summary.phases![0]!, summary.quotes), true);
  assert.equal(phaseQuoteDuplicated({ ...summary.phases![0]!, quote: '另一句话' }, summary.quotes), false);
  const md = minutesNarrativeText({ text: '', kind: 'final', revision: 1, updatedAt: 1, summary, transcriptIncomplete: false,
    evidence: [], coverage: { segmentCount: 0, firstSegmentId: '', lastSegmentId: '', startMs: 0, endMs: 0 } });
  assert.equal(md.split('不能直接把分子相加').length - 1, 1, '重复原话只应出现一次');
  assert.ok(md.includes('课堂原话'));
});

test('阶段独有原话在总结文档中仍随阶段保留', () => {
  const summary: MinutesSummary = {
    overview: '', sections: [], generatedAt: 1, title: '标题', keyPoints: ['要点'],
    phases: [{ sequence: 1, startMs: 0, endMs: 60000, title: '阶段', conclusion: '结论', points: [],
      quote: '阶段独有的原话', quoteAt: '00:10' }],
    quotes: [{ text: '另一句课堂原话', at: '00:20' }],
  };
  const md = minutesNarrativeText({ text: '', kind: 'final', revision: 1, updatedAt: 1, summary, transcriptIncomplete: false,
    evidence: [], coverage: { segmentCount: 0, firstSegmentId: '', lastSegmentId: '', startMs: 0, endMs: 0 } });
  assert.equal(md.split('阶段独有的原话').length - 1, 1);
  assert.ok(md.includes('另一句课堂原话'));
});
