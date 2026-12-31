import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ParticipantStageCourse } from '../../../contracts/interaction.ts';
import type { createAssetStore } from '../assets/asset-store.ts';
import type { createPdfPreview } from '../../adapters/pdf/pdf-preview.ts';
import type { createWordPreview } from '../../adapters/word/word-preview.ts';
import { wordFormat } from '../assets/asset-formats.ts';
import { InteractionError } from './interaction-store.ts';

type CourseAssets = Pick<ReturnType<typeof createAssetStore>, 'getMetadata' | 'openContent'>;
type CourseLayout = { displayCourseId?: string | null; coursePage?: number };
type CourseRenderers = { pdf?: boolean; word?: boolean };
/** 电脑端左栏可直接只读查看的课件类型；视频同步 / 音频 / HTML 暂不纳入。 */
const viewableKinds = new Set(['image', 'pdf', 'word', 'ppt', 'text']);

/**
 * 讲台当前课件（displayCourseId 指向的课件）与共享页码。
 * 无课件、已移除或不是课件用途时返回 null；前端据此镜像左栏并如实提示不支持的类型。
 */
export function resolveStageCourse(layout: CourseLayout | undefined, assets: CourseAssets | undefined,
  renderers: CourseRenderers = {}): ParticipantStageCourse | null {
  const id = layout?.displayCourseId;
  if (!id) return null;
  const asset = assets?.getMetadata(id);
  if (!asset?.available || asset.purpose !== 'course') return null;
  const sharedPage = layout?.coursePage;
  const page = Number.isSafeInteger(sharedPage) && (sharedPage as number) > 0 ? sharedPage as number : 1;
  const viewable = viewableKinds.has(asset.kind)
    && (asset.kind !== 'pdf' || renderers.pdf === true)
    && (asset.kind !== 'word' || renderers.word === true);
  return { id: asset.id, name: asset.name, kind: asset.kind, page, viewable };
}

export function registerStudentCourseRoutes(app: FastifyInstance, options: {
  authenticate: (request: FastifyRequest) => unknown;
  current: () => CourseLayout | undefined;
  assets?: CourseAssets;
  pdf?: ReturnType<typeof createPdfPreview>['render'];
  word?: ReturnType<typeof createWordPreview>['render'];
}) {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  function course(request: FastifyRequest) {
    options.authenticate(request);
    return resolveStageCourse(options.current(), options.assets, { pdf: !!options.pdf, word: !!options.word });
  }
  app.get('/api/participant/desktop-course', (request, reply) =>
    reply.header('Cache-Control', 'no-store').send(course(request)));
  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/api/participant/desktop-course/:id', async (request, reply) => {
    const selected = course(request);
    if (!selected || selected.id !== request.params.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    if (!selected.viewable) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '该课件暂不支持在电脑查看。');
    const content = await options.assets?.openContent(selected.id);
    if (!content) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    try {
      if (selected.kind === 'pdf' || selected.kind === 'word') {
        const raw = request.query.page;
        if (raw !== undefined && !/^[1-9]\d{0,15}$/.test(raw)) throw new InteractionError(400, 'INVALID_PAGE', '课件页码无效。');
        const page = raw === undefined ? selected.page : Number(raw);
        if (!Number.isSafeInteger(page)) throw new InteractionError(400, 'INVALID_PAGE', '课件页码无效。');
        if (page !== selected.page) throw new InteractionError(409, 'COURSE_PAGE_CHANGED', '讲台已翻页。');
        const format = wordFormat(content.asset);
        const result = selected.kind === 'pdf' && options.pdf
          ? await options.pdf(content.file, page, AbortSignal.timeout(60_000))
          : options.word && format ? await options.word(content.file, format, page, AbortSignal.timeout(60_000)) : null;
        if (!result) throw new InteractionError(503, 'COURSE_UNAVAILABLE', '预览不可用。');
        const latest = course(request);
        if (latest?.id !== selected.id || latest.page !== page) throw new InteractionError(409, 'COURSE_PAGE_CHANGED', '讲台已翻页。');
        return reply.type('image/png').header('X-Pdf-Pages', String(result.pageCount)).header('Cache-Control', 'no-store').send(result.png);
      }
      // Only the active course is readable. No student writes or asset catalogue access.
      const bytes = await content.file.readFile();
      if (course(request)?.id !== selected.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
      return reply.type(selected.kind === 'text' ? 'text/plain; charset=utf-8' : content.asset.mime)
        .header('Cache-Control', 'no-store').send(bytes);
    } finally { await content.file.close(); }
  });
  app.get<{ Params: { filename: string } }>('/participant-assets/:filename', async (request, reply) => {
    const name = request.params.filename;
    if (!/^[A-Za-z0-9_-]+\.js$/.test(name)) return reply.code(404).send();
    try { return reply.type('text/javascript').header('Cache-Control', 'no-store').send(await readFile(join(root, 'dist/assets', name))); }
    catch { return reply.code(404).send(); }
  });
}
