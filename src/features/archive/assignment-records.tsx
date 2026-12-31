import { useCallback, useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Button, EmptyState } from '../../components/ui/controls.tsx';
import { Drawer } from '../../components/ui/drawer.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import type {
  AssignmentClassGroup, AssignmentExportRow, AssignmentStreamPage,
} from '../../contracts/submission-export.ts';
import { useIsAdmin } from '../auth/session-role.ts';
import { meetingApi } from '../meeting/meeting-api.ts';
import {
  AssignmentRequestError, assignmentApi, assignmentErrorMessage,
} from './assignment-api.ts';
import { ArchiveDialog } from './archive-dialog.tsx';
import { useSubmissionStream } from './use-submission-stream.ts';

const submittedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const cardTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const streamFailure = '无法读取课堂作业提交，请重试。';
const groupsFailure = '无法读取课堂作业归档，请重试。';

/** 档案库课堂作业：先按课堂归档，点开某堂课再进入该课堂的学生提交卡片墙。 */
export function AssignmentRecords() {
  const [classroom, setClassroom] = useState<AssignmentClassGroup | null>(null);
  if (classroom) {
    return <AssignmentClassroom key={classroom.meetingId} classroom={classroom} onBack={() => setClassroom(null)} />;
  }
  return <AssignmentClassrooms onOpen={setClassroom} />;
}

function AssignmentClassrooms({ onOpen }: { onOpen: (group: AssignmentClassGroup) => void }) {
  const canManage = useIsAdmin();
  const [groups, setGroups] = useState<AssignmentClassGroup[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [currentMeetingId, setCurrentMeetingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');

  useEffect(() => {
    let active = true;
    setError('');
    void assignmentApi.classGroups().then(list => {
      if (active) setGroups(list);
    }, failure => {
      if (active) setError(assignmentErrorMessage(failure, groupsFailure));
    });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void meetingApi.current().then(current => {
      if (active) setCurrentMeetingId(current.id);
    }, () => { /* 仅用于「当前课堂」标记，读取失败不影响浏览。 */ });
    return () => { active = false; };
  }, [canManage]);

  async function exportExcel() {
    if (exporting) return;
    setExporting(true);
    setExportError('');
    try {
      await assignmentApi.exportXlsx();
    } catch (failure) {
      setExportError(assignmentErrorMessage(failure, '导出失败，请重试。'));
    } finally {
      setExporting(false);
    }
  }

  const total = groups?.reduce((sum, group) => sum + group.count, 0) ?? 0;

  return (
    <>
      <div className="page-head archive-heading">
        <h1>课堂作业</h1>
        <Button disabled={!total || exporting} onClick={() => void exportExcel()}>
          {exporting ? '正在导出…' : '导出全部提交（Excel）'}
        </Button>
      </div>
      {exportError && <p className="small assignment-feedback" role="alert">{exportError}</p>}
      {!groups && !error && <p className="small muted assignment-feedback" role="status">正在读取课堂作业归档…</p>}
      {error && <div className="archive-actions assignment-feedback">
        <p role="alert">{error}</p>
        <Button onClick={() => setAttempt(value => value + 1)}>重试</Button>
      </div>}
      {groups && (groups.length ? (
        <>
          <p className="small muted assignment-feedback">共 {groups.length} 堂课 · {total} 份提交 · 按最近提交排序</p>
          <ul className="archive-card-grid archive-class-grid" aria-label="课堂作业归档卡片">
            {groups.map((group) => {
              const date = new Date(group.lastSubmittedAt);
              const title = group.meetingTitle || '未命名课堂';
              const current = canManage && group.meetingId === currentMeetingId;
              return (
                <li key={group.meetingId} className="archive-card-cell">
                  <button type="button" className="archive-card archive-class-card"
                    aria-label={`查看课堂「${title}」的 ${group.count} 份课堂作业`}
                    onClick={() => onOpen(group)}>
                    <span className="archive-card-head">
                      <span className="archive-card-person">
                        <strong className="archive-card-name archive-meeting-name">{title}</strong>
                        <em className="archive-card-class">{current ? '当前课堂' : '已归档课堂'}</em>
                      </span>
                      <time className="archive-card-time" dateTime={date.toISOString()}>{cardTime.format(date)}</time>
                    </span>
                    <span className="archive-class-count">{group.count} 份提交</span>
                    <span className="archive-card-foot">
                      <span>最近提交 {cardTime.format(date)}</span>
                      <span>查看提交</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : <div className="archive-empty">
        <EmptyState><Icon name="folder" /><h3>暂无课堂作业提交</h3></EmptyState>
      </div>)}
    </>
  );
}

/** 单堂课堂的学生提交：卡片墙 + 卡片右上角删除，点开抽屉看全文。 */
function AssignmentClassroom({ classroom, onBack }: { classroom: AssignmentClassGroup; onBack: () => void }) {
  const loadClassroomStream = useCallback(
    (page: number, signal: AbortSignal): Promise<AssignmentStreamPage> =>
      assignmentApi.stream(page, signal, classroom.meetingId),
    [classroom.meetingId],
  );
  const stream = useSubmissionStream<AssignmentExportRow, AssignmentStreamPage>(loadClassroomStream, streamFailure);
  const [opened, setOpened] = useState<AssignmentExportRow | null>(null);
  const [pending, setPending] = useState<AssignmentExportRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [notice, setNotice] = useState('');
  const title = classroom.meetingTitle || '未命名课堂';
  const lockedClassroom = stream.canManage && stream.currentMeetingId === classroom.meetingId;

  function closeDelete() {
    if (deleting) return;
    setPending(null);
    setDeleteError('');
  }

  async function confirmDelete() {
    if (!pending || deleting) return;
    setDeleting(true);
    setDeleteError('');
    setNotice('');
    try {
      await assignmentApi.removeAssignment(pending.id);
      // 分页按偏移取数：还有未加载的记录时删除会让后续偏移错位，直接从第一页重读保持一致。
      if (stream.rows.length < stream.total) stream.retry();
      else stream.removeRow(row => row.id === pending.id);
      setOpened(current => (current?.id === pending.id ? null : current));
      setPending(null);
    } catch (failure) {
      if (failure instanceof AssignmentRequestError && failure.status === 404) {
        if (stream.rows.length < stream.total) stream.retry();
        else stream.removeRow(row => row.id === pending.id);
        setOpened(current => (current?.id === pending.id ? null : current));
        setPending(null);
        setNotice('这条记录已不存在，列表已更新。');
      } else {
        setDeleteError(assignmentErrorMessage(failure, '无法删除这条记录，请重试。'));
      }
    } finally {
      setDeleting(false);
    }
  }

  function openRecordFromKey(event: KeyboardEvent<HTMLDivElement>, row: AssignmentExportRow) {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setOpened(row);
  }

  return (
    <>
      <div className="page-head archive-heading">
        <h1>{title}</h1>
        <Button onClick={onBack}>返回课堂列表</Button>
      </div>
      {notice && <p className="small muted assignment-feedback" role="status">{notice}</p>}
      {stream.loading && <p className="small muted assignment-feedback" role="status">正在读取提交记录…</p>}
      {stream.error && <div className="archive-actions assignment-feedback">
        <p role="alert">{stream.error}</p>
        <Button onClick={stream.retry}>重试</Button>
      </div>}
      {!stream.loading && !stream.error && (stream.rows.length ? (
        <>
          <p className="small muted assignment-feedback">
            共 {stream.total} 份提交 · 按提交时间从近到远{lockedClassroom ? ' · 本场提交结束后才能删除' : ''}
          </p>
          <ul className="archive-card-grid" aria-label="课堂作业提交卡片">
            {stream.rows.map((row) => {
              const date = new Date(row.submittedAt);
              const name = row.name || '未填写姓名';
              const locked = lockedClassroom;
              return <li key={row.id} className="archive-card-cell">
                <div className="archive-card archive-card-clickable" role="button" tabIndex={0}
                  aria-label={`查看${name}的课堂作业：${row.title || '未命名作业'}`}
                  onClick={() => setOpened(row)}
                  onKeyDown={event => openRecordFromKey(event, row)}>
                  <span className="archive-card-head">
                    <SpeakerAvatar name={row.name} asset={row.avatar} className="archive-card-avatar" />
                    <span className="archive-card-person">
                      <strong className="archive-card-name">{name}</strong>
                      <em className="archive-card-class">{row.className || '未填写班级'}</em>
                    </span>
                    <time className="archive-card-time" dateTime={date.toISOString()}>{cardTime.format(date)}</time>
                    {stream.canManage && (
                      <button type="button" className="archive-card-delete" disabled={locked || deleting}
                        aria-label={`删除 ${name} 的这条课堂作业提交`}
                        title={locked ? '本场结束后可删除' : '删除提交'}
                        onClick={event => {
                          event.stopPropagation();
                          setNotice('');
                          setDeleteError('');
                          setPending(row);
                        }}><Icon name="trash" /></button>
                    )}
                  </span>
                  <span className="archive-card-title">{row.title || '未命名作业'}</span>
                  <span className="archive-card-body">{row.body || '未填写内容'}</span>
                  <span className="archive-card-foot">
                    <span>{row.meetingTitle || '未知课堂'}</span>
                    <span>查看全文</span>
                  </span>
                </div>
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
        <EmptyState><Icon name="folder" /><h3>这堂课暂无课堂作业提交</h3></EmptyState>
      </div>)}
      <Drawer label="课堂作业详情" open={opened !== null} onClose={() => setOpened(null)} className="archive-detail-drawer">
        {opened && (() => {
          const date = new Date(opened.submittedAt);
          const name = opened.name || '未填写姓名';
          const locked = stream.canManage && stream.currentMeetingId === opened.meetingId;
          return <div className="archive-detail">
            <div className="archive-detail-person">
              <SpeakerAvatar name={opened.name} asset={opened.avatar} className="archive-card-avatar" />
              <div>
                <strong>{name}</strong>
                <span>{opened.className || '未填写班级'} · {submittedTime.format(date)}</span>
              </div>
            </div>
            <h3 className="archive-detail-title">{opened.title || '未命名作业'}</h3>
            <p className="archive-detail-meta">来自：{opened.meetingTitle || '未知课堂'}</p>
            <div className="archive-detail-body">{opened.body || '未填写内容'}</div>
            {stream.canManage && <div className="archive-detail-actions">
              <Button disabled={locked} aria-label={`删除 ${name} 的这条课堂作业提交`}
                onClick={() => {
                  setNotice('');
                  setDeleteError('');
                  setPending(opened);
                }}>删除这条提交</Button>
              {locked && <p className="small muted">本场结束后可删除</p>}
            </div>}
          </div>;
        })()}
      </Drawer>
      <ArchiveDialog label="删除课堂作业提交" open={pending !== null} busy={deleting} onDismiss={closeDelete}>
        {pending && <div className="archive-dialog-stack">
          <p className="archive-delete-copy">
            删除「{pending.name || '未填写姓名'}」（{pending.meetingTitle || '未知课堂'} / {submittedTime.format(new Date(pending.submittedAt))}）的这条课堂作业提交？删除后无法恢复。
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
