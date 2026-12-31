import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Field, Switch } from '../../components/ui/controls.tsx';
import { assignmentLimits, type ClassworkStatus } from '../../contracts/assignments.ts';
import { interactionApi, meetingErrorText } from '../meeting/meeting-api.ts';

type Operation = { kind: 'toggle' | 'publish' | 'withdraw'; id?: string; controller: AbortController };

export function ClassworkSettings({ meetingId, entryVersion, entryUnavailableDescription, blocked }: {
  meetingId: string;
  entryVersion: string | null;
  entryUnavailableDescription?: string;
  blocked: boolean;
}) {
  const [status, setStatus] = useState<ClassworkStatus | null>(null);
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const enabled = status?.enabled ?? null;
  const publications = status?.publications ?? [];
  const [statusError, setStatusError] = useState('');
  const [operationError, setOperationError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const operation = useRef<Operation | null>(null);
  const version = useRef(0);

  const applyStatus = useCallback((value: ClassworkStatus | null) => {
    setStatus(value);
  }, []);

  useEffect(() => {
    if (!entryVersion) return;
    const controller = new AbortController();
    let timer: number;

    async function refresh(entryVersion: string) {
      const before = version.current;
      const canRead = () => !operation.current;
      const canApply = () => !controller.signal.aborted && version.current === before && canRead();
      try {
        if (canRead()) {
          const status = await interactionApi.classwork(meetingId, entryVersion, controller.signal);
          if (canApply()) {
            applyStatus(status);
            setStatusError('');
          }
        }
      } catch (error) {
        if (canApply()) {
          applyStatus(null);
          setStatusError(meetingErrorText(error, '无法读取本场随堂作业状态。'));
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(entryVersion), 2_000);
      }
    }

    void refresh(entryVersion);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      operation.current?.controller.abort();
      operation.current = null;
    };
  }, [meetingId, entryVersion, applyStatus]);

  function begin(kind: Operation['kind'], label: string = kind, id?: string) {
    if (!entryVersion || blocked || operation.current) return null;
    const controller = new AbortController();
    operation.current = { kind, ...(id ? { id } : {}), controller };
    version.current += 1;
    setPending(label);
    setOperationError('');
    return controller;
  }

  function finish(controller: AbortController) {
    if (operation.current?.controller !== controller) return;
    operation.current = null;
    setPending(null);
  }

  async function toggle(next: boolean) {
    if (!entryVersion) return;
    const controller = begin('toggle');
    if (!controller) return;
    try {
      const result = await interactionApi.changeClasswork(meetingId, entryVersion, next, controller.signal);
      if (!controller.signal.aborted) applyStatus(result);
    } catch (error) {
      if (!controller.signal.aborted) {
        applyStatus(null);
        setOperationError(meetingErrorText(error, '随堂作业状态未得到确认。'));
      }
    } finally {
      finish(controller);
    }
  }

  async function publishOne() {
    if (!entryVersion || !enabled || !title.trim() || !instructions.trim()) return;
    const controller = begin('publish');
    if (!controller) return;
    try {
      const result = await interactionApi.publishClasswork(meetingId, entryVersion, title, instructions, controller.signal);
      if (controller.signal.aborted) return;
      applyStatus(result);
      setTitle('');
      setInstructions('');
    } catch (error) {
      if (!controller.signal.aborted) {
        setOperationError(meetingErrorText(error, '未收到发布结果，草稿已保留。'));
      }
    } finally {
      finish(controller);
    }
  }

  async function withdrawOne(publicationId: string) {
    if (!entryVersion || !enabled) return;
    const controller = begin('withdraw', `withdraw:${publicationId}`, publicationId);
    if (!controller) return;
    try {
      const result = await interactionApi.withdrawClasswork(meetingId, entryVersion, publicationId, controller.signal);
      if (controller.signal.aborted) return;
      applyStatus(result);
    } catch (error) {
      if (!controller.signal.aborted) {
        setOperationError(meetingErrorText(error, '未收到撤回结果，请核对已发布作业。'));
      }
    } finally {
      finish(controller);
    }
  }

  const locked = blocked || pending !== null;
  const reading = !!entryVersion && enabled === null && !statusError;
  const updating = pending === 'toggle';

  return (
    <section className="interaction-setting" aria-label="随堂作业设置">
      <div className="settings-row">
        <span>随堂作业</span>
        {(reading || updating) && <span id="classwork-setting-status" className="interaction-setting-status small muted"
          role="status">{reading ? '读取中…' : '更新中…'}</span>}
        <Switch label="随堂作业" checked={enabled === true} disabled={!entryVersion || enabled === null || locked}
          describedBy={entryVersion ? (reading || updating ? 'classwork-setting-status' : undefined) : entryUnavailableDescription}
          onChange={next => void toggle(next)} />
      </div>
      {statusError && <p className="small" role="alert">{statusError}</p>}
      {operationError && <p className="small" role="alert">{operationError}</p>}
      {enabled && <div className="interaction-classwork-options">
        {publications.length > 0 && (
          <section className="classwork-published" aria-label="已发布作业">
            <p className="small muted">已发布 {publications.length} 条 · 可连续布置多条，学生端会收到新作业提醒。</p>
            <ol className="classwork-published-list">
              {publications.map(item => {
                const withdrawing = pending === `withdraw:${item.id}`;
                return (
                  <li key={item.id} className="interaction-classwork-publication classwork-published-item">
                    <div className="classwork-published-head">
                      <p><strong>{item.title}</strong></p>
                      <Button disabled={locked} onClick={() => void withdrawOne(item.id)}
                        aria-label={`撤回作业「${item.title}」`}>
                        {withdrawing ? '正在撤回…' : '撤回'}
                      </Button>
                    </div>
                    <p>{item.instructions}</p>
                  </li>
                );
              })}
            </ol>
          </section>
        )}
        <form className="interaction-classwork-publication" aria-label="发布新作业" onSubmit={event => {
          event.preventDefault();
          void publishOne();
        }}>
          <label>题目
            <Field required maxLength={assignmentLimits.titleLength} value={title} readOnly={locked}
              onChange={event => setTitle(event.currentTarget.value)} />
          </label>
          <label>作业要求
            <textarea className="field" required rows={3} maxLength={assignmentLimits.bodyLength} value={instructions} readOnly={locked}
              onChange={event => setInstructions(event.currentTarget.value)} />
          </label>
          <Button type="submit" variant="primary" disabled={locked || !title.trim() || !instructions.trim()}>
            {pending === 'publish' ? '正在发布…' : publications.length ? '再发布一条作业' : '发布作业'}
          </Button>
        </form>
      </div>}
    </section>
  );
}
