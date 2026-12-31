import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { qianwenBaseUrl } from '../../../contracts/model-configuration.ts';

type MeetingSkillId = 'meeting-overview' | 'latest-meeting-archive';
const archiveTool = 'read_latest_meeting_materials';

interface InstalledSkill {
  name: string;
  description: string;
  content: string;
  allowedTools: readonly string[];
}

export interface MeetingHarnessOptions {
  prompt: string;
  history?: readonly { role: 'user' | 'assistant'; text: string }[];
  modelId: string;
  baseUrl: string;
  credential: string;
  signal: AbortSignal;
  executeTool: (skillId: MeetingSkillId) => Promise<unknown>;
  installedSkills?: readonly InstalledSkill[];
  builtInMeetingQueries?: boolean;
  onSkillLoaded?: (name: string) => void;
  readArchiveEvidence?: () => Promise<unknown>;
}

const messages = new Map([
  ['NO_COMPLETE_ANSWER', '模型未返回完整的会议答复。'],
  ['MISSING_CREDENTIAL', '千问未配置有效凭据。'],
  ['INVALID_CREDENTIAL', '千问凭据无效。'],
  ['AUTH', '千问鉴权失败，请检查已保存的配置。'],
  ['QUOTA', '千问额度不足。'],
  ['RATE_LIMIT', '千问请求过于频繁，请稍后重试。'],
  ['UNKNOWN_MODEL', '千问模型不可用，请检查配置。'],
]);

function skillIdOf(value: unknown): MeetingSkillId | undefined {
  if (value === 'meeting-overview' || value === 'latest-meeting-archive') return value;
}

export async function runMeetingHarness(options: MeetingHarnessOptions): Promise<string> {
  const { executeTool, onSkillLoaded, readArchiveEvidence, signal: callerSignal, installedSkills = [], builtInMeetingQueries = true } = options;
  const { prompt, history, modelId, baseUrl, credential } = options;
  if (!/^[!-~]{1,4096}$/.test(credential)) throw new Error('千问未配置有效凭据。');
  const timeout = AbortSignal.timeout(35_000);
  const signal = AbortSignal.any([callerSignal, timeout]);
  signal.throwIfAborted();
  const url = new URL(baseUrl);
  const qianwen = baseUrl === qianwenBaseUrl;
  const fixture = url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
    !!url.port && !url.username && !url.password && !url.search && !url.hash;
  if (!qianwen && !fixture) throw new Error('会议 Harness 的模型地址无效。');

  return new Promise<string>((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./meeting-harness-worker.mjs', import.meta.url)), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
      env: {},
      cwd: fileURLToPath(new URL('.', import.meta.url)),
    });
    const installed = new Map(installedSkills.map(skill => [skill.name, skill]));
    const loaded = new Set<string>();
    const called = new Set<string>();
    let settled = false;
    const finish = (error?: unknown, answer?: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      child.kill();
      if (answer !== undefined) resolve(answer);
      else reject(error);
    };
    const abort = () => finish(callerSignal.aborted ? callerSignal.reason : new Error('会议查询超时。'));
    child.once('error', () => finish(new Error('无法启动会议 Harness。')));
    child.once('exit', () => finish(new Error('会议 Harness 提前退出。')));
    child.once('disconnect', () => finish(new Error('会议 Harness 连接中断。')));
    child.on('message', (message: unknown) => {
      if (settled || message === null || typeof message !== 'object') return;
      const data = message as Record<string, unknown>;
      if (data.type === 'skill-loaded') {
        const name = data.name;
        if (typeof name !== 'string' || !installed.has(name) || loaded.has(name)) return;
        try {
          onSkillLoaded?.(name);
          loaded.add(name);
        } catch {
          finish(new Error('无法记录技能调用。'));
        }
      } else if (data.type === 'tool-call') {
        const id = data.skillId;
        let execute: (() => Promise<unknown>) | undefined;
        const skillId = skillIdOf(id);
        if (skillId && builtInMeetingQueries) execute = () => executeTool(skillId);
        else if (id === 'latest-meeting-materials' && readArchiveEvidence && [...loaded].some(name =>
          installed.get(name)?.allowedTools.includes(archiveTool))) execute = readArchiveEvidence;
        if (typeof id !== 'string' || !execute || called.has(id)) {
          finish(new Error('会议 Harness 发出了无法执行的工具调用。'));
          return;
        }
        called.add(id);
        const reply = (result?: string) => {
          if (settled) return;
          child.send({ type: 'tool-result', skillId: id, result }, (error) => {
            if (error) finish(new Error('无法返回会议查询结果。'));
          });
        };
        void Promise.resolve().then(() => {
          signal.throwIfAborted();
          return execute();
        }).then((result) => {
          try { reply(JSON.stringify(result)); } catch { reply(); }
        }, () => reply());
      } else if (data.type === 'complete' && typeof data.answer === 'string') {
        finish(undefined, data.answer);
      } else if (data.type === 'error') {
        const detail = typeof data.code === 'string' ? messages.get(data.code) : undefined;
        finish(new Error(detail ?? '会议 Harness 未能完成这次查询。'));
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    child.send({ prompt, history, modelId, baseUrl, credential, installedSkills, builtInMeetingQueries, archiveEvidenceEnabled: Boolean(readArchiveEvidence) }, (error) => {
      if (error) finish(new Error('无法向会议 Harness 提交任务。'));
    });
  });
}
