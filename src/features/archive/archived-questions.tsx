import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';

import type { InteractionQuestionPage } from '../../contracts/interaction.ts';
import { InteractionQuestionList } from '../meeting/interaction-question-list.tsx';
import { interactionApi, meetingErrorText } from '../meeting/meeting-api.ts';

export function ArchivedQuestions({ meetingId }: { meetingId: string }) {
  const [page, setPage] = useState<InteractionQuestionPage | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (after: number) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const next = await interactionApi.questions(meetingId, after, controller.signal);
      if (controller.signal.aborted) return;
      setPage(previous => previous && after > 0
        ? { ...next, questions: [...previous.questions, ...next.questions] }
        : next);
    } catch (failure) {
      if (!controller.signal.aborted) setError(meetingErrorText(failure, '无法读取原始提问。'));
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [meetingId]);

  useEffect(() => {
    void load(0);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  return (
    <section className="card archive-original-questions" aria-labelledby="archive-original-questions-title">
      <h2 id="archive-original-questions-title">原始提问</h2>
      {page?.questions.length ? <InteractionQuestionList label="原始提问列表" questions={page.questions} /> : null}
      {page && !page.questions.length && <p className="small muted archive-record-notice">本场没有原始提问。</p>}
      {loading && !page && <p className="small muted archive-record-notice" role="status">正在读取原始提问…</p>}
      {error && <p className="small archive-record-notice" role="alert">{error}</p>}
      {(page?.hasMore || error) && (
        <Button disabled={loading} onClick={() => void load(page?.questions.at(-1)?.sequence ?? 0)}>
          {loading ? '正在读取…' : error ? '重试读取原始提问' : '显示更多提问'}
        </Button>
      )}
    </section>
  );
}
