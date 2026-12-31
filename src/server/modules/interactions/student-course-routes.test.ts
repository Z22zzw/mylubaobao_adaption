import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type { Asset } from '../../../contracts/assets.ts';
import { registerStudentCourseRoutes, resolveStageCourse } from './student-course-routes.ts';
import { InteractionError } from './interaction-store.ts';
import { participantError } from './participant-core.ts';

const id = 'aef8bbe2-8b0b-45ed-aa30-946dc0d61c62';
const baseAsset = (over: Partial<Asset>): Asset => ({
  id, kind: 'image', purpose: 'course', name: '课堂课件示例.png', mime: 'image/png', size: 4,
  available: true, createdAt: 1, ...over,
} as Asset);

function assetsOf(asset: Asset | null, bytes = Buffer.from('data')) {
  return {
    getMetadata: (assetId: string) => (asset && assetId === asset.id ? asset : undefined),
    openContent: async (assetId: string) => (asset && assetId === asset.id
      ? { asset, file: { readFile: async () => bytes, close: async () => {} } }
      : null),
  } as never;
}

test('resolveStageCourse：只镜像讲台当前课件，并如实标注电脑端可查看的类型', () => {
  const assets = assetsOf(baseAsset({}));
  assert.equal(resolveStageCourse(undefined, assets), null, '未提供布局时为 null');
  assert.equal(resolveStageCourse({}, assets), null, '未选课件时为 null');
  assert.equal(resolveStageCourse({ displayCourseId: null }, assets), null);
  assert.equal(resolveStageCourse({ displayCourseId: id }, undefined), null, '缺少素材存储时为 null');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ available: false }))), null, '不可用素材不展示');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ purpose: 'background' }))), null, '背景素材不当作课件');

  const image = resolveStageCourse({ displayCourseId: id, coursePage: 3 }, assets);
  assert.deepEqual(image, { id, name: '课堂课件示例.png', kind: 'image', page: 3, viewable: true });
  assert.equal(resolveStageCourse({ displayCourseId: id, coursePage: 0 }, assets)?.page, 1, '非法页码回退第 1 页');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assets)?.page, 1, '缺省页码为第 1 页');

  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'text', mime: 'text/plain' })))?.viewable, true);
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'ppt' })))?.viewable, true);
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'video', mime: 'video/mp4' })))?.viewable, false,
    '视频暂不纳入电脑端课件只读镜像');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'html' })))?.viewable, false);

  const pdfAsset = assetsOf(baseAsset({ kind: 'pdf', mime: 'application/pdf' }));
  assert.equal(resolveStageCourse({ displayCourseId: id }, pdfAsset)?.viewable, false, '无 PDF 渲染器时不可看');
  assert.equal(resolveStageCourse({ displayCourseId: id }, pdfAsset, { pdf: true })?.viewable, true);
  const wordAsset = assetsOf(baseAsset({ kind: 'word' }));
  assert.equal(resolveStageCourse({ displayCourseId: id }, wordAsset)?.viewable, false, '无 Word 渲染器时不可看');
  assert.equal(resolveStageCourse({ displayCourseId: id }, wordAsset, { word: true })?.viewable, true);
});

test('desktop-course 路由：仅当前课件可读，类型不支持与翻页冲突分别给出明确错误码', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => participantError(error, reply));
  let layout: { displayCourseId?: string | null; coursePage?: number } = { displayCourseId: id, coursePage: 2 };
  let asset = baseAsset({});
  const bytes = Buffer.from('课件正文');
  const pdfPageCount = 5;
  let unauthorized = false;
  registerStudentCourseRoutes(app, {
    authenticate: () => { if (unauthorized) throw new InteractionError(401, 'INTERACTION_UNAUTHORIZED', '请重新加入。'); },
    current: () => layout,
    assets: {
      getMetadata: () => asset.available ? asset : undefined,
      openContent: async () => ({ asset, file: { readFile: async () => bytes, close: async () => {} } }),
    } as never,
    pdf: (async (_file: unknown, page: number) => ({ png: Buffer.from('PNG' + page), pageCount: pdfPageCount })) as never,
  });

  const state = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(state.statusCode, 200);
  assert.deepEqual(state.json(), { id, name: '课堂课件示例.png', kind: 'image', page: 2, viewable: true });
  assert.equal(state.headers['cache-control'], 'no-store');

  const image = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.body, '课件正文');

  const missing = await app.inject({ url: '/api/participant/desktop-course/00000000-0000-4000-8000-000000000000' });
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().code, 'COURSE_UNAVAILABLE');

  asset = baseAsset({ kind: 'text', mime: 'text/plain', name: '笔记.txt' });
  const text = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(text.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(text.body, '课件正文');

  asset = baseAsset({ kind: 'video', mime: 'video/mp4' });
  const video = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(video.statusCode, 403);
  assert.equal(video.json().message, '该课件暂不支持在电脑查看。');

  asset = baseAsset({ kind: 'pdf', mime: 'application/pdf' });
  const pdf = await app.inject({ url: `/api/participant/desktop-course/${id}?page=2` });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'image/png');
  assert.equal(pdf.headers['x-pdf-pages'], '5');
  assert.equal(pdf.body, 'PNG2');

  const stale = await app.inject({ url: `/api/participant/desktop-course/${id}?page=1` });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'COURSE_PAGE_CHANGED');

  const badPage = await app.inject({ url: `/api/participant/desktop-course/${id}?page=0` });
  assert.equal(badPage.statusCode, 400);
  assert.equal(badPage.json().code, 'INVALID_PAGE');

  // 渲染期间讲台翻页：渲染结果作废，要求客户端按新页码重取。
  layout = { displayCourseId: id, coursePage: 2 };
  const concurrent = Fastify({ logger: false });
  concurrent.setErrorHandler((error, _request, reply) => participantError(error, reply));
  registerStudentCourseRoutes(concurrent, {
    authenticate: () => {},
    current: () => layout,
    assets: { getMetadata: () => asset, openContent: async () => ({ asset, file: { readFile: async () => bytes, close: async () => {} } }) } as never,
    pdf: (async () => { layout = { displayCourseId: id, coursePage: 4 }; return { png: Buffer.from('PNG'), pageCount: 5 }; }) as never,
  });
  const changed = await concurrent.inject({ url: `/api/participant/desktop-course/${id}?page=2` });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().code, 'COURSE_PAGE_CHANGED');

  layout = { displayCourseId: null };
  const closed = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(closed.statusCode, 200);
  assert.equal(closed.body, 'null');

  unauthorized = true;
  const denied = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().code, 'INTERACTION_UNAUTHORIZED');
  await app.close();
  await concurrent.close();
});
