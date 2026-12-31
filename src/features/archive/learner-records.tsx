import { useState } from 'react';
import { Button, EmptyState } from '../../components/ui/controls.tsx';
import { Drawer } from '../../components/ui/drawer.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import type { LearnerExportRow, LearnerStreamPage } from '../../contracts/submission-export.ts';
import {
  AssignmentRequestError, assignmentApi, assignmentErrorMessage,
} from './assignment-api.ts';
import { ArchiveDialog } from './archive-dialog.tsx';
import { studentApi, studentErrorText } from './student-api.ts';
import { useSubmissionStream } from './use-submission-stream.ts';

const learnerFields: Array<{ key: 'learned' | 'acquired' | 'reflection'; label: string; short: string }> = [
  { key: 'learned', label: '学｜学到了什么', short: '学' },
  { key: 'acquired', label: '习｜习得了什么', short: '习' },
  { key: 'reflection', label: '生｜学习感受', short: '生' },
];
const updatedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const cardTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const streamFailure = '无法读取学习生提交，请重试。';
const loadLearnerStream = (page: number, signal: AbortSignal): Promise<LearnerStreamPage> =>
  assignmentApi.learnerStream(page, signal);

/** 档案库学习生：紧凑卡片墙（借鉴结束课程作业卡片），卡片预览三项、点击在抽屉看全文与删除。 */
export function LearnerRecords() {
  const stream = useSubmissionStream<LearnerExportRow, LearnerStreamPage>(loadLearnerStream, streamFailure);
  const [opened, setOpened] = useState<LearnerExportRow | null>(null);
  const [pending, setPending] = useState<LearnerExportRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [exportError, setExportError] = useState('');
  const [notice, setNotice] = useState('');

  function closeDelete() {
    if (deleting) return;
    setPending(null);
    setDeleteError('');
  }

  const sameRecord = (row: LearnerExportRow, target: LearnerExportRow) =>
    row.studentId === target.studentId && row.meetingId === target.meetingId;

  async function confirmDelete() {
    if (!pending || deleting) return;
    setDeleting(true);
    setDeleteError('');
    setNotice('');
    try {
      await assignmentApi.removeLearner(pending.studentId, pending.meetingId);
      // 分页按偏移取数：还有未加载的记录时删除会让后续偏移错位，直接从第一页重读保持一致。
      if (stream.rows.length < stream.total) stream.retry();
      else stream.removeRow(row => sameRecord(row, pending));
      setOpened(current => (current && sameRecord(current, pending) ? null : current));
      setPending(null);
    } catch (failure) {
      if (failure instanceof AssignmentRequestError && failure.status === 404) {
        if (stream.rows.length < stream.total) stream.retry();
        else stream.removeRow(row => sameRecord(row, pending));
        setOpened(current => (current && sameRecord(current, pending) ? null : current));
        setPending(null);
        setNotice('这条记录已不存在，列表已更新。');
      } else {
        setDeleteError(assignmentErrorMessage(failure, '无法删除这条记录，请重试。'));
      }
    } finally {
      setDeleting(false);
    }
  }

  async function exportExcel() {
    try {
      setExportError('');
      await studentApi.learnerExport();
    } catch (failure) {
      setExportError(studentErrorText(failure, '导出失败，请重试。'));
    }
  }

  return (
    <>
      <div className="page-head archive-heading">
        <h1>学习生</h1>
      </div>
      <div className="archive-actions">
        <Button disabled={!stream.total} onClick={() => void exportExcel()}>导出全部提交（Excel）</Button>
        {exportError && <p className="small" role="alert">{exportError}</p>}
      </div>
      {notice && <p className="small muted assignment-feedback" role="status">{notice}</p>}
      {stream.loading && <p className="small muted assignment-feedback" role="status">正在读取提交记录…</p>}
      {stream.error && <div className="archive-actions assignment-feedback">
        <p role="alert">{stream.error}</p>
        <Button onClick={stream.retry}>重试</Button>
      </div>}
      {!stream.loading && !stream.error && (stream.rows.length ? (
        <>
          <p className="small muted assignment-feedback">共 {stream.total} 份记录 · 按提交时间从近到远</p>
          <ul className="archive-card-grid" aria-label="学习生提交卡片">
            {stream.rows.map((row) => {
              const date = new Date(row.updatedAt);
              const name = row.name || '未填写姓名';
              return <li key={`${row.studentId}:${row.meetingId}`} className="archive-card-cell">
                <button type="button" className="archive-card"
                  aria-label={`查看${name}的学习生记录`}
                  onClick={() => setOpened(row)}>
                  <span className="archive-card-head">
                    <SpeakerAvatar name={row.name} className="archive-card-avatar" />
                    <span className="archive-card-person">
                      <strong className="archive-card-name">{name}</strong>
                      <em className="archive-card-class">{row.className || '未填写班级'}</em>
                    </span>
                    <time className="archive-card-time" dateTime={date.toISOString()}>{cardTime.format(date)}</time>
                  </span>
                  <span className="archive-card-learner">
                    {learnerFields.map(field => (
                      <span key={field.key} className="archive-card-learner-row">
                        <span className="archive-card-learner-label">{field.short}</span>
                        <span className="archive-card-learner-text">{row[field.key] || '—'}</span>
                      </span>
                    ))}
                  </span>
                  <span className="archive-card-foot">
                    <span>{row.meetingTopic || '未知会议'}</span>
                    <span>查看全文</span>
                  </span>
                </button>
              </li>;
            })}
          </ul>
          {stream.hasMore && (
            <div className="submission-more">
              {stream.moreError && <p className="small" role="alert">{stream.moreError}</p>}
              <Button disabled={stream.loadingMore} onClick={stream.loadMore}>
                {stream.loadingMore ? '正在加载…' : `加载更多（已显示 ${stream.rows.length} / ${stream.total}）`}
              </Button>
            </div>
          )}
        </>
      ) : <div className="archive-empty">
        <EmptyState><Icon name="folder" /><h3>暂无学习生提交</h3></EmptyState>
      </div>)}
      <Drawer label="学习生详情" open={opened !== null} onClose={() => setOpened(null)} className="archive-detail-drawer">
        {opened && (() => {
          const date = new Date(opened.updatedAt);
          const name = opened.name || '未填写姓名';
          const locked = stream.canManage && stream.currentMeetingId === opened.meetingId;
          return <div className="archive-detail">
            <div className="archive-detail-person">
              <SpeakerAvatar name={opened.name} className="archive-card-avatar" />
              <div>
                <strong>{name}</strong>
                <span>{opened.className || '未填写班级'} · {updatedTime.format(date)}</span>
              </div>
            </div>
            <p className="archive-detail-meta">来自：{opened.meetingTopic || '未知会议'}</p>
            <dl className="archive-detail-fields">
              {learnerFields.map(field => (
                <div key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{opened[field.key] || '—'}</dd>
                </div>
              ))}
            </dl>
            {stream.canManage && <div className="archive-detail-actions">
              <Button disabled={locked} aria-label={`删除 ${name} 的这条学习生记录`}
                onClick={() => {
                  setNotice('');
                  setDeleteError('');
                  setPending(opened);
                }}>删除这条记录</Button>
              {locked && <p className="small muted">本场结束后可删除</p>}
            </div>}
          </div>;
        })()}
      </Drawer>
      <ArchiveDialog label="删除学习生记录" open={pending !== null} busy={deleting} onDismiss={closeDelete}>
        {pending && <div className="archive-dialog-stack">
          <p className="archive-delete-copy">
            删除「{pending.name || '未填写姓名'}」（{pending.meetingTopic || '未知会议'} / {updatedTime.format(new Date(pending.updatedAt))}）的这条学习生记录？删除后无法恢复。
          </p>
          {deleteError && <p className="small" role="alert">{deleteError}</p>}
          <div className="archive-dialog-actions">
            <Button disabled={deleting} data-archive-initial-focus onClick={closeDelete}>取消</Button>
            <Button variant="primary" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? '正在删除…' : '确认删除'}
            </Button>
          </div>
        </div>}
      </ArchiveDialog>
    </>
  );
}
