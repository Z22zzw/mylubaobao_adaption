import type { FastifyInstance, FastifyReply } from 'fastify';
import { AssignmentError, type createAssignmentStore } from './assignment-store.ts';
import { LearnerError, type createLearnerStore } from './learner-store.ts';
import { assignmentWorkbook, exportFileName, learnerWorkbook } from './submission-export.ts';

/** 导出响应：UTF-8 中文文件名，二进制 xlsx，禁止缓存。 */
function sendXlsx(reply: FastifyReply, bytes: Buffer, fileName: string) {
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return reply.header('Cache-Control', 'no-store')
    .header('Content-Disposition', `attachment; filename="export.xlsx"; filename*=UTF-8''${encoded}`)
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .send(bytes);
}

/** 导出查询参数 studentId：未提供=全部，提供=该学生（空串或非法视为全部之外的无效值）。 */
function exportStudentId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
  throw new AssignmentError(400, 'INVALID_REQUEST', '学生档案编号无效。');
}

const bodyLimit = 32 * 1024;
type IdParams = { Params: { id: string } };

function page(value: unknown) {
  if (value === undefined) return 1;
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : 0;
}

function sendFailure(reply: FastifyReply, error: unknown) {
  if (!(error instanceof AssignmentError || error instanceof LearnerError)) throw error;
  return reply.code(error.statusCode).send({
    code: error.code, message: error.message, retryable: false, requestId: reply.request.id,
    ...(error instanceof AssignmentError && error.current ? { current: error.current } : {}),
  });
}

function respond(reply: FastifyReply, work: () => unknown, status = 200) {
  reply.header('Cache-Control', 'no-store');
  try {
    const result = work();
    return reply.code(status).send(result);
  } catch (error) {
    return sendFailure(reply, error);
  }
}

function respondNoContent(reply: FastifyReply, work: () => void) {
  reply.header('Cache-Control', 'no-store');
  try {
    work();
    return reply.code(204).send();
  } catch (error) {
    return sendFailure(reply, error);
  }
}

export function registerAssignmentRoutes(app: FastifyInstance, store: ReturnType<typeof createAssignmentStore>,
  learner: ReturnType<typeof createLearnerStore>) {
  // 档案库只读视图：学生提交总览 + 按学生看真实提交详情。
  app.get<{ Querystring: { page?: unknown } }>('/api/assignment-roster', (request, reply) =>
    respond(reply, () => store.roster(page(request.query.page))));
  app.get<{ Params: { studentId: string } }>('/api/assignment-roster/:studentId', (request, reply) =>
    respond(reply, () => store.listByStudent(request.params.studentId)));
  app.get<{ Querystring: { page?: unknown } }>('/api/learner-roster', (request, reply) =>
    respond(reply, () => learner.roster(page(request.query.page))));

  // 档案库卡片流：全量真实提交按提交时间倒序分页（含总数），卡片直接带姓名/班级/标题/正文，避免逐学生展开。
  // meetingId 可选：限定某一堂课堂下的学生提交（课堂作业按课堂归档后的第二级列表）。
  app.get<{ Querystring: { page?: unknown; meetingId?: unknown } }>('/api/assignment-stream', (request, reply) => {
    const { meetingId } = request.query;
    if (meetingId !== undefined && typeof meetingId !== 'string') {
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '会议编号无效。', retryable: false });
    }
    return respond(reply, () => store.exportPage(page(request.query.page), meetingId));
  });
  // 课堂作业按课堂归档：每个课堂（会议）一份分组，含提交份数与最近提交时间。
  app.get('/api/assignment-stream/groups', (_request, reply) =>
    respond(reply, () => store.exportGroups()));
  // 大屏暂停/结束态：只看当前会议的真实提交，按提交时间倒序。
  app.get<{ Params: { meetingId: string } }>('/api/assignment-stream/:meetingId', (request, reply) =>
    respond(reply, () => store.exportRows(undefined, request.params.meetingId)
      .sort((a, b) => b.submittedAt - a.submittedAt)));
  app.get<{ Querystring: { page?: unknown } }>('/api/learner-stream', (request, reply) =>
    respond(reply, () => learner.exportPage(page(request.query.page))));

  // 单条删除：仅管理员（教务组不在 staffAllowedRoute DELETE 白名单内），当前课程的记录返回 409。
  app.delete<IdParams>('/api/assignments/:id', (request, reply) =>
    respondNoContent(reply, () => store.deleteSubmission(request.params.id)));
  app.delete<{ Params: { studentId: string; meetingId: string } }>('/api/students/:studentId/learner/:meetingId', (request, reply) =>
    respondNoContent(reply, () => learner.deleteSubmission(request.params.studentId, request.params.meetingId)));

  // Excel 导出：只导出手机端真实提交。studentId 查询参数省略=批量全部，指定=单体。
  app.get<{ Querystring: { studentId?: unknown } }>('/api/assignment-roster/export', (request, reply) => {
    try {
      const rows = store.exportRows(exportStudentId(request.query.studentId));
      return sendXlsx(reply, assignmentWorkbook(rows), exportFileName('课堂作业'));
    } catch (error) {
      if (error instanceof AssignmentError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message, retryable: false });
      }
      throw error;
    }
  });
  app.get<{ Querystring: { studentId?: unknown } }>('/api/learner-roster/export', (request, reply) => {
    try {
      const rows = learner.exportRows(exportStudentId(request.query.studentId));
      return sendXlsx(reply, learnerWorkbook(rows), exportFileName('学习生'));
    } catch (error) {
      if (error instanceof AssignmentError || error instanceof LearnerError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message, retryable: false });
      }
      throw error;
    }
  });

  // 档案接口保留：POST/PATCH 供受控档案录入与隔离性回归使用，但档案库界面不再提供手工录入入口，
  // 且档案库总览只读 participant_assignment_submissions 关联的真实提交，手工记录不会混入。
  app.get<{ Querystring: { page?: unknown } }>('/api/assignments', (request, reply) =>
    respond(reply, () => store.list(page(request.query.page))));
  app.get<{ Querystring: { studentPage?: unknown; meetingPage?: unknown } }>('/api/assignments/options', (request, reply) =>
    respond(reply, () => store.options(page(request.query.studentPage), page(request.query.meetingPage))));
  app.get<IdParams>('/api/assignments/:id', (request, reply) => respond(reply, () => store.detail(request.params.id)));
  app.post('/api/assignments', { bodyLimit }, (request, reply) => respond(reply, () => store.create(request.body), 201));
  app.patch<IdParams>('/api/assignments/:id', { bodyLimit }, (request, reply) =>
    respond(reply, () => store.patch(request.params.id, request.body)));
  app.get<IdParams & { Querystring: { page?: unknown } }>('/api/students/:id/learner', (request, reply) =>
    respond(reply, () => learner.list(request.params.id, page(request.query.page))));
}
