import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FocusEvent, FormEvent, KeyboardEvent } from 'react';
import { Button, EmptyState, Field, IconButton, Select } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { studentImportLimits } from '../../contracts/students.ts';
import type { Student, StudentPage, StudentRosterView } from '../../contracts/students.ts';
import { studentApi, studentErrorText, StudentRequestError } from './student-api.ts';
import { ArchiveDialog } from './archive-dialog.tsx';
import { StudentImport } from './student-import-dialog.tsx';
import { StudentLearnerDrawer } from './student-learner-drawer.tsx';
import './student-table.css';

type StudentEdit = ({ kind: 'cell'; id: string; revision: number } | { kind: 'column' }) & {
  column: string;
  original: string;
  draft: string;
};
type EditFailure = { message: string; conflict: boolean; latest?: Student };
type LearnerStudent = { id: string; name: string; studentClass: string };
type RosterRemoval = { kind: 'one'; id: string; revision: number }
  | { kind: 'all'; version: number }
  | { kind: 'column'; column: string; label: string };
type RemovalPrompt = { label: string; target: RosterRemoval; message: string };

function studentValue(student: Student, column: string) {
  return Object.hasOwn(student.values, column) ? student.values[column] : '';
}

function columnLabel(column: string, labels: StudentPage['columnLabels']) {
  return labels && Object.hasOwn(labels, column) ? labels[column] : column;
}

function AddStudent({ columns, labels, disabled, onAdded, onRefresh }: {
  columns: readonly string[];
  labels: StudentPage['columnLabels'];
  disabled?: boolean;
  onAdded: () => void;
  onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef<{ id: string; values: Record<string, string> } | null>(null);
  const formColumns = columns.length ? columns : ['姓名'];

  function dismiss() {
    if (busy) return;
    if (uncertain) onRefresh();
    pending.current = null;
    setOpen(false);
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const values = Object.fromEntries(formColumns.map(column => [column, String(form.get(column) ?? '')] as const)
      .filter(([, value]) => value !== ''));
    if (!pending.current && !Object.values(values).some(value => value.trim())) {
      setError('请至少填写一项学生资料。');
      return;
    }

    const submitted = pending.current ?? {
      id: crypto.randomUUID(),
      values,
    };
    pending.current = submitted;
    setBusy(true);
    setError('');
    try {
      await studentApi.add(submitted.id, submitted.values);
      pending.current = null;
      setOpen(false);
      onAdded();
    } catch (failure) {
      const mayHaveSaved = !(failure instanceof StudentRequestError) || failure.status >= 500;
      if (!mayHaveSaved) pending.current = null;
      setUncertain(mayHaveSaved);
      setError(studentErrorText(failure, '未收到保存结果，重试会核对同一次录入。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button aria-haspopup="dialog" disabled={disabled} onClick={(event) => {
        event.currentTarget.focus();
        setError('');
        setUncertain(false);
        setOpen(true);
      }}>手动添加</Button>
      <ArchiveDialog label="手动添加学生" open={open} busy={busy} onDismiss={dismiss}>
        {open && (
          <form className="archive-dialog-stack" onSubmit={(event) => void add(event)}>
            <div className="student-form-fields">
              {formColumns.map((column, index) => (
                <label key={column}>{columnLabel(column, labels)}
                  <Field name={column} data-archive-initial-focus={index === 0 ? '' : undefined}
                    readOnly={busy || uncertain} maxLength={studentImportLimits.cellLength} />
                </label>
              ))}
            </div>
            {error && <p className="student-feedback" role="alert">{error}</p>}
            <div className="archive-dialog-actions">
              <Button disabled={busy} onClick={dismiss}>取消</Button>
              <Button type="submit" variant="primary" disabled={busy}>
                {busy ? '正在添加…' : uncertain ? '重试添加' : '添加学生'}
              </Button>
            </div>
          </form>
        )}
      </ArchiveDialog>
    </>
  );
}

export function StudentTable() {
  const [request, setRequest] = useState<{ page: number; attempt: number; view: StudentRosterView }>({ page: 1, attempt: 0, view: 'current' });
  const [page, setPage] = useState<StudentPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [edit, setEdit] = useState<StudentEdit | null>(null);
  const [failure, setFailure] = useState<EditFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const savingEdit = useRef(false);
  const nextEdit = useRef<{ target: StudentEdit; element: HTMLButtonElement } | null>(null);
  const [review, setReview] = useState(false);
  const [learnerStudent, setLearnerStudent] = useState<LearnerStudent | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [removalPrompt, setRemovalPrompt] = useState<RemovalPrompt | null>(null);
  const removalHadFocus = useRef(false);
  const [roleSaving, setRoleSaving] = useState(false);
  const [roleError, setRoleError] = useState('');
  const rosterToolbar = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const editInput = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void studentApi.list(request.page, request.view, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    }, error => {
      if (!controller.signal.aborted) setLoadError(studentErrorText(error, '无法读取学生档案，请重试。'));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [request]);

  function refresh(pageNumber = page?.page ?? 1) {
    setLoading(true);
    setRequest(previous => ({ ...previous, page: pageNumber, attempt: previous.attempt + 1 }));
  }

  function changeRoster(view: StudentRosterView) {
    setPage(null);
    setRemoveError('');
    setRequest(previous => ({ ...previous, page: 1, view }));
  }

  function requestRemove(prompt: RemovalPrompt, button: HTMLButtonElement) {
    if (removeDisabled || removing) return;
    setRemoveError('');
    removalHadFocus.current = document.activeElement === button;
    setRemovalPrompt(prompt);
  }

  function dismissRemoval() {
    if (removing) return;
    setRemovalPrompt(null);
    setRemoveError('');
  }

  async function confirmRemove() {
    const prompt = removalPrompt;
    if (!prompt || removeDisabled) return;
    const removal = prompt.target;
    setRemoving(true);
    setRemoveError('');
    try {
      if (removal.kind === 'all') await studentApi.clear(removal.version);
      else if (removal.kind === 'column') await studentApi.removeColumn(removal.column, removal.label);
      else await studentApi.remove(removal.id, removal.revision);
      const pageNumber = page?.page ?? 1;
      const previousPage = removal.kind === 'one' && page?.students.length === 1 ? Math.max(1, pageNumber - 1) : pageNumber;
      setRemovalPrompt(null);
      refresh(removal.kind === 'all' ? 1 : previousPage);
      if (removalHadFocus.current) {
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) {
            rosterToolbar.current?.querySelector('select')?.focus({ preventScroll: true });
          }
        });
      }
    } catch (error) {
      setRemoveError(studentErrorText(error, '未收到操作结果，请重试。'));
      if (error instanceof StudentRequestError && (error.status === 409 || error.status === 404)) refresh(1);
    } finally {
      setRemoving(false);
    }
  }

  function finishEdit(restoreFocus: boolean, saved?: Student) {
    const next = nextEdit.current;
    nextEdit.current = null;
    setFailure(null);
    setReview(false);
    if (next?.element.isConnected) {
      const target = next.target;
      const original = target.kind === 'cell' && saved?.id === target.id ? studentValue(saved, target.column) : target.original;
      origin.current = next.element;
      setEdit(target.kind === 'cell' && saved?.id === target.id
        ? { ...target, revision: saved.revision, original, draft: original } : target);
      requestAnimationFrame(() => editInput.current?.focus({ preventScroll: true }));
      return;
    }
    setEdit(null);
    if (restoreFocus) {
      const element = origin.current;
      requestAnimationFrame(() => element?.isConnected && element.focus({ preventScroll: true }));
    }
  }

  function beginEdit(target: StudentEdit, element: HTMLButtonElement) {
    if (edit) {
      nextEdit.current = { target, element };
      void saveEdit(false);
      return;
    }
    origin.current = element;
    setEdit(target);
  }

  function replaceStudent(student: Student) {
    setPage(current => current && ({
      ...current, students: current.students.map(entry => entry.id === student.id ? student : entry),
    }));
  }

  async function toggleAdmin(student: Student) {
    if (removeDisabled || roleSaving) return;
    const next = !student.admin;
    setRoleSaving(true);
    setRoleError('');
    try {
      await studentApi.setAdmin(student.id, next);
      setPage(current => current && ({
        ...current, students: current.students.map(entry => entry.id === student.id
          ? { ...entry, ...(next ? { admin: true } : { admin: false }) } : entry),
      }));
    } catch (error) {
      setRoleError(studentErrorText(error, '管理员标记未保存，请重试。'));
      if (error instanceof StudentRequestError && (error.status === 409 || error.status === 404)) refresh();
    } finally {
      setRoleSaving(false);
    }
  }

  async function saveEdit(restoreFocus: boolean) {
    if (!edit || savingEdit.current) return;
    if (failure?.conflict) {
      nextEdit.current = null;
      return;
    }
    const draft = edit.kind === 'column' ? edit.draft.trim() : edit.draft;
    if (edit.original === draft) {
      finishEdit(restoreFocus);
      return;
    }
    if (edit.kind === 'column' && !draft) {
      nextEdit.current = null;
      setFailure({ message: '表头不能为空。', conflict: false });
      return;
    }
    savingEdit.current = true;
    setSaving(true);
    setFailure(null);
    try {
      let saved: Student | undefined;
      if (edit.kind === 'column') {
        const { column, label } = await studentApi.renameColumn(edit.column, edit.original, draft);
        setPage(current => {
          if (!current) return current;
          const labels = { ...current.columnLabels, [column]: label };
          if (label === column) delete labels[column];
          return { ...current, columnLabels: labels };
        });
      } else {
        saved = await studentApi.update(edit.id, edit.revision, { [edit.column]: draft });
        replaceStudent(saved);
      }
      finishEdit(restoreFocus && document.activeElement === editInput.current, saved);
    } catch (error) {
      nextEdit.current = null;
      const conflict = error instanceof StudentRequestError &&
        (edit.kind === 'column' ? error.code === 'COLUMN_LABEL_STALE' || error.code === 'COLUMN_REMOVED' : error.status === 409);
      const latest = edit.kind === 'cell' && conflict && error.current?.id === edit.id ? error.current : undefined;
      setFailure({
        conflict, latest,
        message: latest ? '这条学生档案已在另一处修改，当前草稿仍保留。'
          : studentErrorText(error, '未收到保存结果，草稿仍保留，请重试。'),
      });
    } finally {
      savingEdit.current = false;
      setSaving(false);
    }
  }

  // 只在当前活动列里的值才算有效；历史默认（姓名/班级）可能已不存在，
  // 归一化成空字符串表示「不指定」，避免无效值把另一角色的保存一起卡住。
  function roleValue(column: string | undefined): string {
    return column && (page?.columns ?? []).includes(column) ? column : '';
  }

  async function changeRole(role: 'name' | 'class', column: string) {
    if (!page || roleSaving || removeDisabled) return;
    const next = { ...page.fieldRoles, [role]: column, [role === 'name' ? 'class' : 'name']: roleValue(page.fieldRoles[role === 'name' ? 'class' : 'name']) };
    setRoleSaving(true);
    setRoleError('');
    try {
      await studentApi.setFieldRoles(next);
      refresh();
    } catch (error) {
      setRoleError(studentErrorText(error, '字段角色未保存，请重试。'));
    } finally {
      setRoleSaving(false);
    }
  }

  function useLatest() {
    if (edit?.kind !== 'cell' || !failure?.latest) return;
    const latest = failure.latest;
    replaceStudent(latest);
    setEdit({ ...edit, revision: latest.revision, original: studentValue(latest, edit.column) });
    setFailure(null);
    setReview(true);
    editInput.current?.focus({ preventScroll: true });
  }

  function renderEditor(target: StudentEdit, label: string) {
    const field = {
      className: 'field', 'aria-label': label, autoFocus: true, value: target.draft, readOnly: saving,
      ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => { editInput.current = element; },
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        setEdit({ ...target, draft: event.currentTarget.value });
        if (failure && !failure.conflict) setFailure(null);
      },
      onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && (target.kind === 'column' || !event.shiftKey)) {
          event.preventDefault();
          void saveEdit(true);
        } else if (event.key === 'Escape' && !savingEdit.current) {
          event.preventDefault();
          if (failure?.conflict && !failure.latest) refresh();
          finishEdit(true);
        }
      },
      onBlur: (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) void saveEdit(false);
      },
    };
    return (
      <div className="student-cell-editor">
        {target.kind === 'column' ? <input {...field} maxLength={studentImportLimits.headerLength} onFocus={event => event.currentTarget.select()} />
          : <textarea {...field} rows={2} maxLength={studentImportLimits.cellLength} />}
        {failure && <p className="small" role="alert">{failure.message}</p>}
        {review && <p className="small">当前值：{target.original || '空白'}</p>}
        {failure?.latest && <Button onClick={useLatest}>读取最新值</Button>}
      </div>
    );
  }

  const columns = page?.columns ?? [];
  const labels = page?.columnLabels;
  const pageCount = page ? Math.max(1, Math.ceil(page.total / page.pageSize)) : 1;
  const currentRoster = request.view === 'current';
  const rosterBusy = loading || !!loadError || removing;
  const removeDisabled = rosterBusy || !!edit;

  return (
    <>
      <div className="page-head archive-heading">
        <h1>学生档案</h1>
        {currentRoster && <div className="archive-actions">
          <StudentImport disabled={!!edit || removing} onImported={() => refresh(1)} />
          <AddStudent columns={columns} labels={labels} disabled={removeDisabled}
            onRefresh={() => refresh(1)} onAdded={() => refresh(1)} />
        </div>}
      </div>
      <div ref={rosterToolbar} className="student-inline-actions student-roster-toolbar">
        <Select aria-label="名单范围" value={request.view} disabled={!!edit || removing} onChange={event =>
          changeRoster(event.currentTarget.value === 'removed' ? 'removed' : 'current')}>
          <option value="current">当前名单</option>
          <option value="removed">已移出</option>
        </Select>
        {currentRoster && page && page.total > 0 && <Button disabled={removeDisabled}
          onClick={event => requestRemove({
            label: '清空名单',
            target: { kind: 'all', version: page.rosterVersion },
            message: `确定清空当前名单？名单内 ${page.total} 名学生都会移出当前名单，历史档案仍保留。`,
          }, event.currentTarget)}>清空名单</Button>}
      </div>
      {currentRoster && columns.length > 0 && (
        <div className="student-inline-actions student-role-toolbar">
          <span className="small muted">名单识别字段</span>
          <label className="small">姓名列
            <Select aria-label="姓名识别列" value={roleValue(page?.fieldRoles.name)} disabled={roleSaving || removeDisabled}
              onChange={event => void changeRole('name', event.currentTarget.value)}>
              <option value="">不指定</option>
              {columns.map(column =>
                <option key={column} value={column}>{columnLabel(column, labels)}</option>)}
            </Select>
          </label>
          <label className="small">班级列
            <Select aria-label="班级识别列" value={roleValue(page?.fieldRoles.class)} disabled={roleSaving || removeDisabled}
              onChange={event => void changeRole('class', event.currentTarget.value)}>
              <option value="">不指定</option>
              {columns.map(column =>
                <option key={column} value={column}>{columnLabel(column, labels)}</option>)}
            </Select>
          </label>
          {roleError && <span className="small" role="alert">{roleError}</span>}
        </div>
      )}
      {loading && <p className="small muted student-feedback" role="status">正在读取学生档案…</p>}
      {loadError && <div className="student-inline-actions student-feedback">
        <p role="alert">{loadError}</p><Button onClick={() => refresh(request.page)}>重试</Button>
      </div>}
      {page && (
        <>
          {page.students.length ? (
            <div className="student-table-scroll" tabIndex={0} role="region" aria-label="学生档案表格">
              <table className="student-grid" aria-label="学生档案">
                <thead><tr><th scope="col">#</th>{columns.map(column => {
                  const title = columnLabel(column, labels);
                  const current = edit?.kind === 'column' && edit.column === column ? edit : null;
                  return <th scope="col" key={column}>
                    {currentRoster ? <div className="student-column-heading">
                      <Button className="student-cell-value student-heading-value" aria-label={`编辑表头 ${title}`}
                        hidden={!!current} disabled={rosterBusy}
                        onClick={event => beginEdit({ kind: 'column', column, original: title, draft: title }, event.currentTarget)}>
                        {title}
                      </Button>
                      {!current && (
                        <IconButton icon="close" className="student-column-remove" label={`删除列 ${title}`} disabled={removeDisabled}
                          onClick={event => requestRemove({
                            label: '删除列',
                            target: { kind: 'column', column, label: title },
                            message: `确定删除「${title}」列？该列所有学生的填写内容将一并删除，无法恢复。`,
                          }, event.currentTarget)} />
                      )}
                    </div> : title}
                    {current && renderEditor(current, `表头 ${title}`)}
                  </th>;
                })}
                  {currentRoster && <th scope="col" className="student-admin-action">管理员</th>}
                  <th scope="col" className="student-learner-action">学习生</th>
                  {currentRoster && <th scope="col" className="student-remove-action">操作</th>}
                </tr></thead>
                <tbody>
                  {page.students.map((student, index) => {
                    const position = (page.page - 1) * page.pageSize + index + 1;
                    const name = studentValue(student, page.fieldRoles.name).trim() || '该学生';
                    const studentClass = studentValue(student, page.fieldRoles.class).trim();
                    return (
                      <tr key={student.id}>
                        <th scope="row">{position}</th>
                        {columns.map(column => {
                          const current = edit?.kind === 'cell' && edit.id === student.id && edit.column === column ? edit : null;
                          const label = `第 ${position} 行 ${columnLabel(column, labels)}`;
                          const value = studentValue(student, column);
                          return (
                            <td key={column}>
                              {currentRoster ? <Button className="student-cell-value" aria-label={`编辑${label}`} title={value || '空白'} hidden={!!current}
                                aria-description={value || '空白'} disabled={rosterBusy}
                                onClick={event => beginEdit({ kind: 'cell', id: student.id, column, revision: student.revision,
                                  original: value, draft: value }, event.currentTarget)}>{value || '—'}</Button> : value || '—'}
                              {current && renderEditor(current, label)}
                            </td>
                          );
                        })}
                        {currentRoster && <td className="student-admin-action">
                          <Button aria-label={`${student.admin ? '取消' : '设为'}管理员：${name}`}
                            aria-pressed={!!student.admin} aria-description={`第 ${position} 行${studentClass ? ' · ' + studentClass : ''}`}
                            className={student.admin ? 'student-admin-on' : undefined}
                            disabled={removeDisabled || roleSaving} onClick={() => void toggleAdmin(student)}>
                            {student.admin ? '管理员' : '设为'}
                          </Button>
                        </td>}
                        <td className="student-learner-action">
                          <Button aria-label={`查看${name}的学习生`} aria-description={`第 ${position} 行${studentClass ? ' · ' + studentClass : ''}`}
                            aria-haspopup="dialog" disabled={!!edit || removing} onClick={event => {
                              event.currentTarget.focus();
                              setLearnerStudent({ id: student.id, name, studentClass });
                            }}>查看</Button>
                        </td>
                        {currentRoster && <td className="student-remove-action">
                          <Button aria-label={`移出${name}`} aria-description={`第 ${position} 行${studentClass ? ' · ' + studentClass : ''}`}
                            disabled={removeDisabled} onClick={event => requestRemove({
                              label: '移出学生',
                              target: { kind: 'one', id: student.id, revision: student.revision },
                              message: `确定将「${name}」移出当前名单？移出后不再出现在当前名单，历史档案仍保留。`,
                            }, event.currentTarget)}>移出</Button>
                        </td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="archive-empty">
              <EmptyState><Icon name="folder" /><h3>{currentRoster ? '当前名单为空' : '暂无已移出的学生'}</h3></EmptyState>
            </div>
          )}
          {pageCount > 1 && (
            <nav className="student-pagination" aria-label="学生档案分页">
              <Button disabled={removeDisabled || page.page <= 1} onClick={() => refresh(page.page - 1)}>上一页</Button>
              <span className="small muted">第 {page.page} / {pageCount} 页</span>
              <Button disabled={removeDisabled || page.page >= pageCount} onClick={() => refresh(page.page + 1)}>下一页</Button>
            </nav>
          )}
        </>
      )}
      {learnerStudent && <StudentLearnerDrawer key={learnerStudent.id} studentId={learnerStudent.id}
        name={learnerStudent.name} studentClass={learnerStudent.studentClass}
        onClose={() => setLearnerStudent(null)} />}
      <ArchiveDialog label={removalPrompt?.label ?? '移出学生'} open={removalPrompt !== null} busy={removing}
        onDismiss={dismissRemoval}>
        {removalPrompt && <div className="archive-dialog-stack">
          <p className="archive-delete-copy">{removalPrompt.message}</p>
          {removeError && <p className="student-feedback" role="alert">{removeError}</p>}
          <div className="archive-dialog-actions">
            <Button disabled={removing} data-archive-initial-focus onClick={dismissRemoval}>取消</Button>
            <Button variant="primary" disabled={removing} onClick={() => void confirmRemove()}>
              {removing ? '正在处理…' : '确认'}
            </Button>
          </div>
        </div>}
      </ArchiveDialog>
    </>
  );
}
