import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ChatStreamEvent, ChatTurn } from '../../../contracts/chat.ts';
import type { WorkshopActivity } from '../../../contracts/installed-skills.ts';
import { latestMeetingMaterialsTool, type ArchiveEvidence } from '../../../contracts/meeting-materials.ts';
import { qianwenBaseUrl, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import { latestMeetingArchiveSkillId, meetingOverviewSkillId, type SkillId } from '../../../contracts/skills.ts';
import type { createInstalledSkillStore } from '../skills/installed-skill-store.ts';
import type { createSkillRunner } from '../skills/skill-runner.ts';
import { ChatModelError, type ModelChatMessage, validateQianwenChatProvider } from './local-chat-model.ts';
import type { runMeetingHarness } from './meeting-harness-runtime.ts';

export type RunMeetingHarness = typeof runMeetingHarness;
type SkillEvent = Extract<ChatStreamEvent, { type: 'skill-start' | 'skill-result' | 'skill-loaded' | 'archive-evidence' }>;
type Workshop = {
  installed: ReturnType<typeof createInstalledSkillStore>;
  record: (id: string, event: WorkshopActivity) => boolean;
  readArchive: () => ArchiveEvidence | null;
};

function requestedSkill(prompt: string) {
  return /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/u.exec(prompt)?.[1];
}

export function createMeetingHarnessReply(run: RunMeetingHarness, runner: ReturnType<typeof createSkillRunner>,
  readCredential: () => string | undefined, { installed, record, readArchive }: Workshop) {
  return {
    applies(provider: ProviderConfiguration, prompt: string) {
      return provider.baseUrl === qianwenBaseUrl && (
        installed.meetingQueryEnabled() || installed.forHarness().length > 0 || Boolean(requestedSkill(prompt))
      );
    },
    async *stream(provider: ProviderConfiguration, turn: ChatTurn, messages: ModelChatMessage[],
      signal: AbortSignal): AsyncGenerator<string | SkillEvent> {
      const credential = readCredential();
      validateQianwenChatProvider(provider, credential);
      const explicit = requestedSkill(turn.prompt);
      if (explicit) {
        const skill = installed.read(explicit);
        if (!skill) throw new ChatModelError(404, 'SKILL_NOT_INSTALLED', '没有安装这个技能，请在「设置 → Skills」查看。');
        if (!skill.enabled) throw new ChatModelError(409, 'SKILL_DISABLED', '该技能已关闭，请在「设置 → Skills」开启。');
      }

      signal.throwIfAborted();
      const controller = new AbortController();
      const requestSignal = AbortSignal.any([signal, controller.signal]);
      const events = new Readable({ objectMode: true, read() {} });
      const abort = () => events.destroy();
      signal.addEventListener('abort', abort, { once: true });
      const snapshot = installed.forHarness();
      const builtInMeetingQueries = installed.meetingQueryEnabled();
      const loaded = new Set<string>();
      const executed = new Map<SkillId, unknown>();

      function currentSkill(id: string) {
        const original = snapshot.find(skill => skill.id === id);
        const current = installed.read(id);
        return original && current?.enabled && current.installedAt === original.installedAt && current.content === original.content
          ? current : undefined;
      }

      function publishActivity(event: WorkshopActivity) {
        requestSignal.throwIfAborted();
        if (!record(turn.id, event)) throw new Error('本次任务已结束。');
        events.push({ ...event, turnId: turn.id } satisfies SkillEvent);
      }

      function onSkillLoaded(id: string) {
        requestSignal.throwIfAborted();
        const skill = currentSkill(id);
        if (!skill) throw new Error('技能已关闭、卸载或变更。');
        if (loaded.has(id)) return;
        publishActivity({ type: 'skill-loaded', skill: { id, description: skill.description } });
        loaded.add(id);
      }

      async function readArchiveEvidence() {
        requestSignal.throwIfAborted();
        if (!Array.from(loaded).some(id => currentSkill(id)?.allowedTools.includes(latestMeetingMaterialsTool))) {
          throw new Error('请先加载已授权读取会议资料的技能。');
        }
        const evidence = readArchive();
        if (!evidence) return { error: { code: 'NO_ARCHIVED_MEETING', message: '没有可读取的已结束会议档案。' } };
        publishActivity({ type: 'archive-evidence', evidence });
        return evidence;
      }

      async function executeTool(skillId: SkillId) {
        requestSignal.throwIfAborted();
        if (skillId !== meetingOverviewSkillId && skillId !== latestMeetingArchiveSkillId) {
          throw new Error('该工具未注册。');
        }
        if (!builtInMeetingQueries || !installed.meetingQueryEnabled()) throw new Error('会议查询已关闭。');
        if (executed.has(skillId)) return executed.get(skillId);
        const requestId = randomUUID();
        events.push({ type: 'skill-start', turnId: turn.id, skillId, requestId } satisfies SkillEvent);
        const result = runner.run({ requestId, skillId, conversationId: turn.conversationId, input: {} });
        events.push({ type: 'skill-result', turnId: turn.id, run: result } satisfies SkillEvent);
        // The local result includes the topic and speaker. The cloud model sees status fields only.
        const detail = '具体会议名称和演讲人请查看本机查询结果。';
        const modelResult = result.status === 'failed' ? { error: result.error }
          : result.skillId === meetingOverviewSkillId
            ? { phase: result.output.phase, remainingMs: result.output.remainingMs, detail }
            : { recording: result.output.recording, transcript: result.output.transcript, minutes: result.output.minutes, detail };
        executed.set(skillId, modelResult);
        return modelResult;
      }

      try {
        const history = messages.slice(0, -1).flatMap(({ role, content }) =>
          role !== 'system' && typeof content === 'string' ? [{ role, text: content }] : []);
        const execution = Promise.resolve().then(() => run({
          prompt: turn.prompt, modelId: provider.modelId, baseUrl: provider.baseUrl,
          credential, signal: requestSignal, executeTool, history,
          installedSkills: snapshot.map(({ id, description, content, allowedTools }) => ({ name: id, description, content, allowedTools })),
          builtInMeetingQueries, onSkillLoaded,
          ...(snapshot.some(skill => skill.allowedTools.includes(latestMeetingMaterialsTool)) && { readArchiveEvidence }),
        }));
        void execution.then(text => {
          if (events.destroyed) return;
          const safe = text.replaceAll(credential, '［凭据已隐藏］').slice(0, 64 * 1024);
          if (safe) events.push(safe);
          events.push(null);
        }, (error) => {
          if (events.destroyed) return;
          // 保留子进程返回的真实原因（超时/鉴权/额度等），否则用户只看到笼统失败无从排查。
          // 仍做凭据脱敏与长度截断，避免把敏感信息或异常堆栈透到前端。
          const detail = error instanceof Error ? error.message : '';
          const safe = detail.replaceAll(credential, '［凭据已隐藏］').slice(0, 240);
          events.destroy(new ChatModelError(502, 'MEETING_HARNESS_FAILED',
            safe ? `会议助手未完成这次任务：${safe}` : '会议助手未完成这次任务，请检查千问连接后重试。'));
        });
        for await (const event of events as AsyncIterable<string | SkillEvent>) yield event;
      } finally {
        signal.removeEventListener('abort', abort);
        controller.abort();
        events.destroy();
      }
    },
  };
}
