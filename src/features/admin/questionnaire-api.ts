import type {
  QuestionnaireAiMeta, QuestionnaireDraft, QuestionnaireResults, QuestionnaireSummary,
} from '../../contracts/questionnaires.ts';

export class QuestionnaireRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseFailure(response: Response): Promise<QuestionnaireRequestError> {
  const body = await response.json().catch(() => ({})) as { message?: unknown; code?: unknown };
  const message = typeof body.message === 'string' && body.message.trim()
    ? body.message : '操作失败，请重试。';
  return new QuestionnaireRequestError(message, response.status, typeof body.code === 'string' ? body.code : '');
}

async function request<T>(path: string, signal: AbortSignal, options: RequestInit = {}): Promise<T> {
  const response = await fetch('/api' + path, {
    cache: 'no-store', ...options, signal,
  });
  if (!response.ok) throw await parseFailure(response);
  return response.json() as Promise<T>;
}

const meetingPath = (meetingId: string) => '/meetings/' + encodeURIComponent(meetingId) + '/questionnaires';

export interface QuestionnaireDraftResponse {
  draft: QuestionnaireDraft;
  meta: { model: string; promptVersion: string; latencyMs: number };
}

export interface QuestionnaireListResponse {
  questionnaires: QuestionnaireSummary[];
}

export const questionnaireApi = {
  list: (meetingId: string, signal: AbortSignal): Promise<QuestionnaireListResponse> =>
    request(meetingPath(meetingId), AbortSignal.any([signal, AbortSignal.timeout(10_000)])),

  draft: (meetingId: string, input: { topic: string; note: string; count: number; types: string[] }, signal: AbortSignal): Promise<QuestionnaireDraftResponse> =>
    request(meetingPath(meetingId) + '/draft', AbortSignal.any([signal, AbortSignal.timeout(30_000)]), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  publish: (
    meetingId: string,
    payload: QuestionnaireDraft & { source: 'manual' | 'ai'; ai?: QuestionnaireAiMeta },
    signal: AbortSignal,
  ): Promise<QuestionnaireListResponse & { questionnaire: QuestionnaireSummary }> =>
    request(meetingPath(meetingId), AbortSignal.any([signal, AbortSignal.timeout(10_000)]), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  withdraw: (meetingId: string, questionnaireId: string, signal: AbortSignal): Promise<QuestionnaireListResponse> =>
    request(meetingPath(meetingId) + '/' + encodeURIComponent(questionnaireId), AbortSignal.any([signal, AbortSignal.timeout(10_000)]), {
      method: 'DELETE',
    }),

  results: (questionnaireId: string, signal: AbortSignal): Promise<QuestionnaireResults> =>
    request('/questionnaires/' + encodeURIComponent(questionnaireId) + '/results', AbortSignal.any([signal, AbortSignal.timeout(10_000)])),

  exportUrl: (questionnaireId: string) => '/api/questionnaires/' + encodeURIComponent(questionnaireId) + '/export',

  errorMessage: (error: unknown, fallback: string) =>
    error instanceof QuestionnaireRequestError ? error.message : fallback,
};
