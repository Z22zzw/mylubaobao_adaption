import { useLayoutEffect, useRef, useState } from 'react';
import type { PublicInteractionEntrySnapshot } from '../../contracts/interaction.ts';
import { interactionApi, meetingErrorText } from '../meeting/meeting-api.ts';

type EntryScope = { controller: AbortController; version: number; pending: boolean };

export function usePublicInteractionEntry(meetingId: string, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<PublicInteractionEntrySnapshot | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState<{ open: boolean; message: string } | null>(null);
  const [pending, setPending] = useState(false);
  const scope = useRef<EntryScope | null>(null);
  const snapshotRef = useRef<PublicInteractionEntrySnapshot | null>(null);
  const loading = useRef<Promise<PublicInteractionEntrySnapshot | null> | null>(null);

  function setLatest(value: PublicInteractionEntrySnapshot | null) {
    snapshotRef.current = value;
    setSnapshot(value);
  }

  useLayoutEffect(() => {
    setLatest(null);
    loading.current = null;
    setReadError('');
    setActionError(null);
    setPending(false);
    if (!enabled) return;
    const controller = new AbortController();
    const current: EntryScope = { controller, version: 0, pending: false };
    scope.current = current;
    let timer: number;

    async function refresh() {
      const version = current.version;
      const canPublish = () => !controller.signal.aborted && version === current.version && !current.pending;
      try {
        if (!current.pending) {
          const latest = await interactionApi.publicEntry(meetingId, controller.signal);
          if (canPublish()) {
            setLatest(latest);
            setReadError('');
            setActionError(error => error?.open === !!latest.entry ? null : error);
          }
        }
      } catch (error) {
        if (canPublish()) setReadError(meetingErrorText(error, '无法读取本场公网入口。'));
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5_000);
      }
    }

    void refresh();
    return () => {
      scope.current = null;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [meetingId, enabled]);

  async function ensureLoaded() {
    const current = scope.current;
    if (!current) return null;
    if (snapshotRef.current) return snapshotRef.current;
    if (loading.current) return loading.current;
    const task = interactionApi.publicEntry(meetingId, current.controller.signal)
      .then(latest => {
        if (!current.controller.signal.aborted) {
          setLatest(latest);
          setReadError('');
        }
        return latest;
      })
      .catch((error: unknown) => {
        if (!current.controller.signal.aborted) setReadError(meetingErrorText(error, '无法读取本场公网入口。'));
        return null;
      })
      .finally(() => { loading.current = null; });
    loading.current = task;
    return task;
  }

  async function change(open: boolean) {
    const current = scope.current;
    if (!current || current.pending || !snapshotRef.current?.origin || readError) return;
    current.version += 1;
    current.pending = true;
    const { signal } = current.controller;
    setPending(true);
    setActionError(null);
    try {
      const latest = await interactionApi.changePublicEntry(meetingId, open, signal);
      if (!signal.aborted) setLatest(latest);
    } catch (error) {
      if (!signal.aborted) {
        setLatest(null);
        setActionError({ open, message: meetingErrorText(error, '未能确认公网入口状态，请稍后重试。') });
      }
    } finally {
      current.pending = false;
      if (!signal.aborted) setPending(false);
    }
  }

  return {
    entry: enabled ? snapshot?.entry ?? null : null,
    origin: enabled ? snapshot?.origin ?? null : null,
    loading: enabled && !snapshot && !readError,
    pending,
    readError,
    actionError: actionError?.message ?? '',
    hasEntry: enabled && !!snapshotRef.current?.entry,
    ensureLoaded,
    change,
  };
}
