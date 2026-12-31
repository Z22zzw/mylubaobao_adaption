import type { FastifyInstance, FastifyReply } from 'fastify';
import { studentImportLimits, studentPageSize, type StudentImportImageEdits, type StudentImportSelection } from '../../../contracts/students.ts';
import { createStudentOcr, OcrImportError } from '../../adapters/ocr/ocr-adapter.ts';
import { StudentStoreError, type createStudentStore } from './student-import-service.ts';
import { parseStudentSpreadsheet, SpreadsheetError } from './student-spreadsheet.ts';

type Store = ReturnType<typeof createStudentStore>;
type IdParams = { Params: { id: string } };
const studentValuesBodyLimit = 4 * 1024 * 1024;
const selectionBodyLimit = 128 * 1024;

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function columnLabel(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= studentImportLimits.headerLength;
}

// 字段角色允许空字符串表示「不指定」（例如名单里没有班级列）。
function roleColumn(value: unknown): value is string {
  return typeof value === 'string' && value.length <= studentImportLimits.headerLength && (!value || !!value.trim());
}

function exactFields(body: unknown, allowed: string[]): body is Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).length === allowed.length && allowed.every(key => Object.hasOwn(body, key));
}

function invalid(message: string): never {
  throw new StudentStoreError(400, 'INVALID_REQUEST', message);
}

function decodeName(header: unknown, kind = '表格'): string {
  if (typeof header !== 'string') invalid(`缺少${kind}文件名。`);
  let name: string;
  try {
    name = decodeURIComponent(header);
  } catch {
    invalid(`${kind}文件名格式无效。`);
  }
  if (!name.trim() || name.length > 255 || /[/\\]/.test(name) ||
      Array.from(name).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    invalid(`请选择具有有效文件名的${kind}。`);
  }
  return name;
}

function readImageEdits(value: unknown): StudentImportImageEdits {
  if (!exactFields(value, ['headerRowNumber', 'columnLabels', 'cellEdits']) || !positiveInteger(value.headerRowNumber) ||
      !Array.isArray(value.columnLabels) || value.columnLabels.length > studentImportLimits.columnsPerSheet ||
      !Array.isArray(value.cellEdits) || value.cellEdits.length > studentImportLimits.cells) {
    invalid('请确认图片表头、列名和需要校正的内容。');
  }
  return {
    headerRowNumber: value.headerRowNumber,
    columnLabels: value.columnLabels.map(entry => {
      if (!exactFields(entry, ['columnId', 'label']) || !id(entry.columnId) || typeof entry.label !== 'string') {
        invalid('图片列名格式无效，请重新确认。');
      }
      return { columnId: entry.columnId, label: entry.label };
    }),
    cellEdits: value.cellEdits.map(entry => {
      if (!exactFields(entry, ['rowNumber', 'columnId', 'value']) || !positiveInteger(entry.rowNumber) ||
          !id(entry.columnId) || typeof entry.value !== 'string') {
        invalid('单元格校正格式无效，请重新确认。');
      }
      return { rowNumber: entry.rowNumber, columnId: entry.columnId, value: entry.value };
    }),
  };
}

function readSelection(body: unknown): StudentImportSelection {
  const fields = ['sheetId', 'columnIds', 'rowNumbers'];
  if ((!exactFields(body, fields) && !exactFields(body, [...fields, 'image'])) || !id(body.sheetId) ||
      !Array.isArray(body.columnIds) || !body.columnIds.length ||
      body.columnIds.length > studentImportLimits.columnsPerSheet || !body.columnIds.every(id) ||
      !Array.isArray(body.rowNumbers) || !body.rowNumbers.length ||
      body.rowNumbers.length > studentImportLimits.rowsPerSheet || !body.rowNumbers.every(positiveInteger)) {
    invalid('请选择一张工作表、要导入的列和行。');
  }
  return {
    sheetId: body.sheetId, columnIds: body.columnIds, rowNumbers: body.rowNumbers,
    ...(Object.hasOwn(body, 'image') ? { image: readImageEdits(body.image) } : {}),
  };
}

function respondError(reply: FastifyReply, error: unknown) {
  const known = error instanceof SpreadsheetError
    ? new StudentStoreError(400, 'IMPORT_INVALID_FILE', error.message)
    : error;
  if (!(known instanceof StudentStoreError || known instanceof OcrImportError)) throw error;
  return reply.code(known.statusCode).send({
    code: known.code,
    message: known.message,
    retryable: known instanceof OcrImportError && known.statusCode >= 500,
    requestId: reply.request.id,
    ...(known instanceof StudentStoreError && known.current ? { current: known.current } : {}),
  });
}

function respond(reply: FastifyReply, work: () => unknown, status = 200) {
  reply.header('Cache-Control', 'no-store');
  try {
    const payload = work();
    return reply.code(status).send(payload);
  } catch (error) {
    return respondError(reply, error);
  }
}

export function registerStudentRoutes(app: FastifyInstance, store: Store, cloudOcr?: ReturnType<typeof createStudentOcr>) {
  let ocr: ReturnType<typeof createStudentOcr> | undefined = cloudOcr;
  let closing = false;
  const closeOcr = async () => {
    closing = true;
    await ocr?.close();
  };
  app.addHook('preClose', closeOcr);
  app.addHook('onClose', closeOcr);
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  // Treat literal spreadsheet headings as data. All field writes use own entries.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, app.getDefaultJsonParser('ignore', 'ignore'));

  app.get<{ Querystring: { page?: unknown; view?: unknown } }>('/api/students', (request, reply) => respond(reply, () => {
    const { page: raw = '1', view = 'current' } = request.query;
    if (view !== 'current' && view !== 'removed') invalid('学生名单类型无效。');
    const page = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : 0;
    if (!positiveInteger(page) || !Number.isSafeInteger((page - 1) * studentPageSize)) invalid('页码格式无效。');
    return store.list(page, view);
  }));

  app.post('/api/students', { bodyLimit: studentValuesBodyLimit }, (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!exactFields(body, ['requestId', 'values']) || !id(body.requestId)) invalid('学生新增请求格式无效。');
    return store.createStudent(body.requestId, body.values);
  }, 201));

  app.patch('/api/students/columns', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!exactFields(body, ['column', 'expectedLabel', 'label']) || !columnLabel(body.column) ||
        !columnLabel(body.expectedLabel) || typeof body.label !== 'string') {
      invalid('表头修改请求格式无效。');
    }
    return store.renameColumn(body.column, body.expectedLabel, body.label);
  }));

  app.delete('/api/students/columns', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!exactFields(body, ['column', 'expectedLabel']) || !columnLabel(body.column) || !columnLabel(body.expectedLabel)) {
      invalid('表头移除请求格式无效。');
    }
    store.removeColumn(body.column, body.expectedLabel);
  }, 204));

  app.patch('/api/students/field-roles', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!exactFields(body, ['name', 'class']) || !roleColumn(body.name) || !roleColumn(body.class)) {
      invalid('姓名字段角色请求格式无效。');
    }
    return store.setFieldRoles({ name: body.name, class: body.class });
  }));

  app.patch<IdParams>('/api/students/:id', { bodyLimit: studentValuesBodyLimit }, (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!id(request.params.id) || !exactFields(body, ['expectedRevision', 'values']) ||
        !positiveInteger(body.expectedRevision)) invalid('学生修改请求或版本格式无效。');
    return store.patchStudent(request.params.id, body.expectedRevision, body.values);
  }));

  app.patch<IdParams>('/api/students/:id/admin', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!id(request.params.id) || !exactFields(body, ['admin']) || typeof body.admin !== 'boolean') {
      invalid('管理员设置请求格式无效。');
    }
    return store.setAdmin(request.params.id, body.admin);
  }));

  app.delete<IdParams>('/api/students/:id', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!id(request.params.id) || !exactFields(body, ['expectedRevision']) ||
        !positiveInteger(body.expectedRevision)) invalid('学生移除请求或版本格式无效。');
    store.removeStudent(request.params.id, body.expectedRevision);
  }, 204));

  app.delete('/api/students', (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!exactFields(body, ['expectedRosterVersion']) || typeof body.expectedRosterVersion !== 'number' ||
        !Number.isSafeInteger(body.expectedRosterVersion) || body.expectedRosterVersion < 0) {
      invalid('清空名单请求或版本格式无效。');
    }
    return store.clearRoster(body.expectedRosterVersion);
  }));

  app.post('/api/imports', { bodyLimit: studentImportLimits.fileBytes }, (request, reply) => respond(reply, () => {
    if (!Buffer.isBuffer(request.body)) {
      throw new StudentStoreError(415, 'IMPORT_INVALID_UPLOAD', '请上传表格文件的原始内容。');
    }
    const fileName = decodeName(request.headers['x-import-name']);
    return store.stageImport(fileName, parseStudentSpreadsheet(fileName, request.body));
  }, 201));

  app.post('/api/imports/image', { bodyLimit: studentImportLimits.fileBytes }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    let stagedId: string | undefined;
    const abort = () => controller.abort();
    function closeResponse() {
      if (reply.raw.writableFinished) return;
      abort();
      if (!stagedId) return;
      try {
        store.cancelImport(stagedId);
      } catch (error) {
        if (!(error instanceof StudentStoreError && error.code === 'IMPORT_ALREADY_COMMITTED')) {
          request.log.error('无法清理中断的图片导入预览。');
        }
      }
    }
    const disconnected = () => controller.signal.aborted || request.raw.aborted || reply.raw.destroyed;
    request.raw.once('aborted', abort);
    reply.raw.once('close', closeResponse);
    try {
      if (disconnected()) return reply;
      if (closing) throw new OcrImportError(503, 'OCR_UNAVAILABLE', '应用正在关闭，重新启动后可识别图片。');
      if (!Buffer.isBuffer(request.body)) {
        throw new StudentStoreError(415, 'IMPORT_INVALID_UPLOAD', '请上传图片文件的原始内容。');
      }
      const fileName = decodeName(request.headers['x-import-name'], '图片');
      ocr ??= createStudentOcr();
      const sheets = await ocr.recognize(fileName, request.body, controller.signal);
      if (disconnected()) return reply;
      const preview = store.stageImport(fileName, sheets);
      stagedId = preview.id;
      return reply.code(201).send(preview);
    } catch (error) {
      if (disconnected()) return reply;
      return respondError(reply, error);
    } finally {
      request.raw.off('aborted', abort);
      if (!stagedId) reply.raw.off('close', closeResponse);
    }
  });

  app.get<IdParams>('/api/imports/:id', (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('导入编号格式无效。');
    return store.getImport(request.params.id);
  }));

  app.delete<IdParams>('/api/imports/:id', (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('导入编号格式无效。');
    store.cancelImport(request.params.id);
  }, 204));

  app.post<IdParams>('/api/imports/:id/commit', { bodyLimit: selectionBodyLimit }, (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('导入编号格式无效。');
    return store.commitImport(request.params.id, readSelection(request.body));
  }));
}
