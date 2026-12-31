import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { captionSettingsPath, type CaptionPreferences, type CaptionSettings, type CaptionSource } from '../../../contracts/captions.ts';
import { CaptionError } from './caption-service.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createCaptionSettings(db: DatabaseSync, defaultSource: CaptionSource = 'native') {
  db.exec(readFileSync(new URL('../../db/migrations/019-caption-preferences.sql', import.meta.url), 'utf8'));
  const get = db.prepare('SELECT source FROM caption_preferences WHERE id = 1');
  // Existing databases have a required corrections column. Keep it without reading or applying saved rules.
  const save = db.prepare(`
    INSERT INTO caption_preferences (id, source, corrections) VALUES (1, ?, '[]')
    ON CONFLICT(id) DO UPDATE SET source = excluded.source
  `);

  return {
    readPreferences(): CaptionPreferences {
      const row = get.get() as { source: CaptionSource } | undefined;
      return { source: row?.source ?? defaultSource };
    },
    savePreferences(input: unknown) {
      if (!isObject(input) || Object.keys(input).length !== 1 || (input.source !== 'native' && input.source !== 'qwen')) {
        throw new CaptionError(400, 'INVALID_CAPTION_SETTINGS', '请选择有效的字幕来源。');
      }
      save.run(input.source);
    },
  };
}

export function registerCaptionSettingsRoutes(app: FastifyInstance, settings: ReturnType<typeof createCaptionSettings>,
  isActive: () => boolean, credentialStatus: () => CaptionSettings['qwenCredential']) {
  function respond(reply: FastifyReply, update?: () => void) {
    reply.header('Cache-Control', 'no-store');
    try {
      const active = isActive();
      if (update && active) throw new CaptionError(409, 'CAPTION_SETTINGS_BUSY', '请先在会议页关闭实时字幕，再修改设置。');
      update?.();
      return reply.send({
        ...settings.readPreferences(), active,
        qwenCredential: credentialStatus(),
      } satisfies CaptionSettings);
    } catch (error) {
      if (!(error instanceof CaptionError)) throw error;
      return reply.code(error.statusCode).send({
        code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
      });
    }
  }

  app.get(captionSettingsPath, (_request, reply) => respond(reply));
  app.put(captionSettingsPath, { bodyLimit: 12 * 1024 }, (request, reply) =>
    respond(reply, () => settings.savePreferences(request.body)));
}
