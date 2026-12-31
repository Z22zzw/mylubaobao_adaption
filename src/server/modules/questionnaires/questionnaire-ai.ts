/**
 * 问卷 AI 代写编排：固定走千问 Token Plan（场景 questionnaire.draft），一次一份。
 *
 * - 同场单飞：Map<meetingId, AbortController>，并发第二次立即 409 QUESTIONNAIRE_AI_BUSY；
 * - 每场 10 分钟最多 6 次（滑动窗口，进程内计数，重启清零），超限 429 QUESTIONNAIRE_AI_RATE_LIMITED；
 * - 25 秒超时；客户端断开立即中止上游请求并释放占位；
 * - 输出经 parseQuestionnaireDraft 归一化 + 共享契约验收，合格题 < 3 判 502 QUESTIONNAIRE_AI_INVALID；
 * - 日志事件 questionnaire_ai 只记状态/耗时/题数，不记内容原文。
 */
import type { QuestionnaireDraft } from '../../../contracts/questionnaires.ts';
import type { ModelChatMessage } from '../agent/local-chat-model.ts';
import {
  buildQuestionnaireMessages, parseQuestionnaireDraft, questionnairePromptVersion,
  type QuestionnaireDraftRequest,
} from './questionnaire-draft.ts';
import { QuestionnaireError } from './questionnaire-store.ts';

export interface QuestionnaireAiResult {
  draft: QuestionnaireDraft;
  meta: { model: string; promptVersion: string; latencyMs: number };
}

export interface QuestionnaireAiOptions {
  /** 由 router.streamFor('questionnaire.draft') 适配：接收消息与信号，产出文本增量。 */
  stream: (messages: ModelChatMessage[], signal: AbortSignal) => AsyncGenerator<string>;
  /** 当前是否有可用的 Token Plan 凭据（无 Key 直接 503，不发起请求）。 */
  available: () => boolean;
  model: string;
  now?: () => number;
  log?: (event: string, detail: Record<string, unknown>) => void;
  timeoutMs?: number;
  windowMs?: number;
  windowMax?: number;
}

export function createQuestionnaireDraftService(options: QuestionnaireAiOptions) {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const timeoutMs = options.timeoutMs ?? 25_000;
  const windowMs = options.windowMs ?? 10 * 60_000;
  const windowMax = options.windowMax ?? 6;
  const inFlight = new Map<string, AbortController>();
  const attempts = new Map<string, number[]>();

  function recentAttempts(meetingId: string, at: number): number[] {
    const list = (attempts.get(meetingId) ?? []).filter(time => at - time < windowMs);
    if (list.length) attempts.set(meetingId, list);
    else attempts.delete(meetingId);
    return list;
  }

  async function generate(meetingId: string, request: QuestionnaireDraftRequest, clientSignal?: AbortSignal): Promise<QuestionnaireAiResult> {
    if (!options.available()) {
      log('questionnaire_ai', { meetingId, status: 'unavailable', model: options.model });
      throw new QuestionnaireError(503, 'QUESTIONNAIRE_AI_UNAVAILABLE', '还没有配置千问 Token Plan Key，不能使用 AI 代写。');
    }
    if (inFlight.has(meetingId)) {
      log('questionnaire_ai', { meetingId, status: 'busy', model: options.model });
      throw new QuestionnaireError(409, 'QUESTIONNAIRE_AI_BUSY', '上一份问卷还在生成中，请稍候。');
    }
    const startedAt = now();
    const recent = recentAttempts(meetingId, startedAt);
    if (recent.length >= windowMax) {
      log('questionnaire_ai', { meetingId, status: 'rate_limited', model: options.model });
      throw new QuestionnaireError(429, 'QUESTIONNAIRE_AI_RATE_LIMITED', '生成太频繁，请稍后再试。');
    }
    attempts.set(meetingId, [...recent, startedAt]);

    const controller = new AbortController();
    inFlight.set(meetingId, controller);
    let cancelledByClient = false;
    let timedOut = false;
    const onClientAbort = () => { cancelledByClient = true; controller.abort(); };
    if (clientSignal) {
      if (clientSignal.aborted) { cancelledByClient = true; controller.abort(); }
      else clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const started = now();
    try {
      let text = '';
      for await (const chunk of options.stream(buildQuestionnaireMessages(request), controller.signal)) {
        if (controller.signal.aborted) break;
        text += chunk;
      }
      const latencyMs = now() - started;
      if (cancelledByClient) throw new QuestionnaireError(499, 'QUESTIONNAIRE_AI_CANCELLED', '已取消生成。');
      if (timedOut) throw new QuestionnaireError(502, 'QUESTIONNAIRE_AI_FAILED', '模型响应超时，请重试。');
      const parsed = parseQuestionnaireDraft(text, request.topic);
      if (!parsed.ok) {
        log('questionnaire_ai', {
          meetingId, status: 'invalid', model: options.model, latencyMs, questionCount: 0, dropped: parsed.dropped,
        });
        throw new QuestionnaireError(502, 'QUESTIONNAIRE_AI_INVALID', '模型返回的问卷不完整，请重试。');
      }
      log('questionnaire_ai', {
        meetingId, status: 'ok', model: options.model, latencyMs,
        questionCount: parsed.draft.questions.length, dropped: parsed.dropped,
      });
      return {
        draft: parsed.draft,
        meta: { model: options.model, promptVersion: questionnairePromptVersion, latencyMs },
      };
    } catch (error) {
      if (error instanceof QuestionnaireError) throw error;
      const latencyMs = now() - started;
      if (cancelledByClient) {
        log('questionnaire_ai', { meetingId, status: 'cancelled', model: options.model, latencyMs });
        throw new QuestionnaireError(499, 'QUESTIONNAIRE_AI_CANCELLED', '已取消生成。');
      }
      if (timedOut) {
        log('questionnaire_ai', { meetingId, status: 'timeout', model: options.model, latencyMs });
        throw new QuestionnaireError(502, 'QUESTIONNAIRE_AI_FAILED', '模型响应超时，请重试。');
      }
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'CHAT_MODEL_CREDENTIAL') {
        log('questionnaire_ai', { meetingId, status: 'unavailable', model: options.model, latencyMs });
        throw new QuestionnaireError(503, 'QUESTIONNAIRE_AI_UNAVAILABLE', '还没有配置千问 Token Plan Key，不能使用 AI 代写。');
      }
      log('questionnaire_ai', { meetingId, status: 'failed', model: options.model, latencyMs, reason: String(code ?? 'unknown') });
      throw new QuestionnaireError(502, 'QUESTIONNAIRE_AI_FAILED', '模型服务暂时不可用，请稍后重试。');
    } finally {
      clearTimeout(timer);
      if (clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
      if (inFlight.get(meetingId) === controller) inFlight.delete(meetingId);
    }
  }

  return {
    generate,
    activeCount: () => inFlight.size,
    shutdown() {
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
    },
  };
}

export type QuestionnaireDraftService = ReturnType<typeof createQuestionnaireDraftService>;
