import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InteractionEntrySnapshot } from '../../contracts/interaction.ts';
import { interactionApi, meetingErrorText, MeetingRequestError, type InteractionShareKind } from './meeting-api.ts';

type EntryRead = { key?: string; attempt: number };
type EntryState = InteractionEntrySnapshot & { error: string; read?: EntryRead };
type Mutation = 'entry' | 'learner' | 'course-follow' | 'mobile-course-share' | 'raise' | InteractionShareKind;
type EntryScope = { controller: AbortController; version: number; pending: Mutation | null };

export function useInteractionEntry(meetingId: string, enabled: boolean, readKey?: string) {
  const [state, setState] = useState<EntryState | null>(null);
  const [pending, setPending] = useState<Mutation | null>(null);
  const [actionError, setActionError] = useState('');
  const [readAttempt, setReadAttempt] = useState(0);
  const scope = useRef<EntryScope | null>(null);
  const read = useMemo<EntryRead>(() => ({ key: readKey, attempt: readAttempt }), [readKey, readAttempt]);
  const refreshPdfEntry = useCallback(() => setReadAttempt(attempt => attempt + 1), []);

  useLayoutEffect(() => {
    setState(null);
    setPending(null);
    setActionError('');
    if (!enabled) return;
    const controller = new AbortController();
    const current: EntryScope = { controller, version: 0, pending: null };
    scope.current = current;
    return () => {
      scope.current = null;
      controller.abort();
    };
  }, [meetingId, enabled]);

  useLayoutEffect(() => {
    const active = scope.current;
    if (!active) return;
    const current: EntryScope = active;
    const controller = new AbortController();
    const signal = AbortSignal.any([current.controller.signal, controller.signal]);
    let timer: number;

    async function refresh() {
      const version = current.version;
      const canPublish = () => !signal.aborted && current.version === version && !current.pending;
      try {
        if (!current.pending) {
          const snapshot = await interactionApi.entry(meetingId, signal);
          if (canPublish()) setState({ ...snapshot, error: '', read });
        }
      } catch (error) {
        if (canPublish()) {
          const message = meetingErrorText(error, '无法读取本场手机入口。');
          setState({ entry: null, metrics: null, error: message, read });
        }
      } finally {
        if (!signal.aborted) timer = window.setTimeout(refresh, 5_000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [meetingId, enabled, read]);

  async function mutate(kind: Mutation, request: (signal: AbortSignal) => Promise<InteractionEntrySnapshot>, fallback: string) {
    const current = scope.current;
    if (!enabled || !current || current.pending) return;
    current.version += 1;
    current.pending = kind;
    const signal = current.controller.signal;
    setPending(kind);
    setActionError('');
    try {
      const snapshot = await request(signal);
      if (!signal.aborted) setState({ ...snapshot, error: '' });
    } catch (error) {
      if (signal.aborted) return;
      if (kind !== 'entry' && error instanceof MeetingRequestError && [404, 409, 410].includes(error.status)) setState(null);
      setActionError(meetingErrorText(error, fallback));
    } finally {
      current.pending = null;
      if (!signal.aborted) setPending(null);
    }
  }

  const entry = enabled ? state?.entry ?? null : null;
  const entryVersion = entry?.qrVersion;
  const courseSurface = entry ? state?.courseSurface ?? (state?.courseFollowing ? 'display' : undefined) : undefined;
  const scoped = read.key !== undefined && state?.read === read ? state : null;
  return {
    entry,
    publicEntryOpen: enabled && state?.publicEntryOpen === true,
    metrics: enabled ? state?.metrics ?? null : null,
    sharing: {
      transcript: !!entry && state?.transcriptShared === true,
    },
    learnerEnabled: !!entry && state?.learnerEnabled === true,
    raiseEnabled: state?.raiseEnabled === true,
    videoGrantId: entry ? state?.videoGrantId : undefined,
    courseSurface,
    courseFollowing: courseSurface === 'display',
    loading: enabled && !state,
    error: state?.error || '',
    pdfEntry: scoped,
    refreshPdfEntry,
    pending: pending === 'entry',
    sharingPending: pending === 'transcript' ? pending : null,
    learnerPending: pending === 'learner',
    courseFollowPending: pending === 'course-follow',
    mobileCourseSharePending: pending === 'mobile-course-share',
    raisePending: pending === 'raise',
    actionError,
    change: (address: string | null) => mutate('entry', signal => interactionApi.changeEntry(meetingId, address, signal), '入口状态未更新，请重试。'),
    changeShare: (kind: InteractionShareKind, shared: boolean) => {
      if (!entryVersion) return;
      return mutate(kind, signal => interactionApi.changeShare(meetingId, kind, entryVersion, shared, signal),
        '未能确认实录共享状态，请重试。');
    },
    changeLearner: (learnerEnabled: boolean) => {
      if (!entryVersion) return;
      return mutate('learner', signal => interactionApi.changeLearner(meetingId, entryVersion, learnerEnabled, signal),
        '未能确认学习生状态，请重试。');
    },
    changeCourseFollow: (courseFollowing: boolean) => {
      if (!entryVersion) return;
      return mutate('course-follow', signal => interactionApi.changeCourseFollow(meetingId, entryVersion, courseFollowing, signal),
        '未能确认课件同步状态，请重试。');
    },
    changeMobileCourseShare: (enabled: boolean) => {
      if (!entryVersion) return;
      return mutate('mobile-course-share', signal => interactionApi.changeMobileCourseShare(meetingId, entryVersion, enabled, signal),
        '未能确认手机端课件共享状态，请重试。');
    },
    changeRaise: (enabled: boolean) => {
      if (!entryVersion) return;
      return mutate('raise', signal => interactionApi.changeRaise(meetingId, entryVersion, enabled, signal),
        '未能确认举手提问设置，请重试。');
    },
  };
}
