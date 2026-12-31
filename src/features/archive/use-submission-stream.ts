import { useCallback, useEffect, useRef, useState } from 'react';
import type { SubmissionStreamPage } from '../../contracts/submission-export.ts';
import { useIsAdmin } from '../auth/session-role.ts';
import { meetingApi } from '../meeting/meeting-api.ts';
import { assignmentErrorMessage } from './assignment-api.ts';

/**
 * 档案库提交卡片流：分页加载更多 + 总数，附带当前课程 ID 供禁用删除。
 * 只读接口失败时保留已加载内容；「加载更多」失败只影响底部提示，可重试而不清空列表。
 */
export function useSubmissionStream<Row, Page extends SubmissionStreamPage<Row>>(
  fetchPage: (page: number, signal: AbortSignal) => Promise<Page>,
  fallback: string,
) {
  const canManage = useIsAdmin();
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [moreError, setMoreError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [currentMeetingId, setCurrentMeetingId] = useState<string | null>(null);
  const moreRequest = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const lastPage = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    moreRequest.current?.abort();
    loadingMoreRef.current = false;
    setLoading(true);
    setLoadingMore(false);
    setError('');
    setMoreError('');
    lastPage.current = 0;
    void fetchPage(1, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      lastPage.current = result.page;
      setRows(result.items);
      setTotal(result.total);
      setPage(result.page);
    }, (failure: unknown) => {
      if (!controller.signal.aborted) setError(assignmentErrorMessage(failure, fallback));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
      moreRequest.current?.abort();
      loadingMoreRef.current = false;
    };
  }, [attempt, fetchPage, fallback]);

  useEffect(() => {
    if (!canManage) return;
    let active = true;
    const readCurrent = () => {
      void meetingApi.current().then(current => {
        if (active) setCurrentMeetingId(current.id);
      }, () => { /* 服务端仍会拦截当前课程记录删除。 */ });
    };
    const onFocus = () => readCurrent();
    window.addEventListener('focus', onFocus);
    readCurrent();
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [canManage]);

  const loadMore = useCallback(() => {
    if (loadingMoreRef.current || rows.length >= total) return;
    const controller = new AbortController();
    moreRequest.current?.abort();
    moreRequest.current = controller;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setMoreError('');
    const next = lastPage.current + 1;
    void fetchPage(next, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      lastPage.current = result.page;
      setRows(previous => [...previous, ...result.items]);
      setTotal(result.total);
      setPage(result.page);
    }, (failure: unknown) => {
      if (!controller.signal.aborted) setMoreError(assignmentErrorMessage(failure, fallback));
    }).finally(() => {
      if (controller.signal.aborted) return;
      loadingMoreRef.current = false;
      setLoadingMore(false);
    });
  }, [fetchPage, fallback, rows.length, total]);

  const retry = useCallback(() => setAttempt(current => current + 1), []);

  const removeRow = useCallback((predicate: (row: Row) => boolean) => {
    setRows(previous => previous.filter(row => !predicate(row)));
    setTotal(current => Math.max(0, current - 1));
  }, []);

  return {
    rows, total, page, loading, loadingMore, error, moreError,
    hasMore: rows.length < total,
    canManage, currentMeetingId,
    loadMore, retry, removeRow,
  };
}
