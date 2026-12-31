import type { ClassworkPublication, ParticipantClassworkState } from '../../../contracts/assignments.ts';
import { AssignmentError, type createAssignmentStore } from './assignment-store.ts';

type AssignmentStore = ReturnType<typeof createAssignmentStore>;
type Store = Pick<AssignmentStore, 'hasStudent' | 'listParticipant' | 'createParticipant'> &
  Partial<Pick<AssignmentStore, 'readPublication' | 'readPublications' | 'publishClasswork' | 'withdrawClasswork' | 'submittedPublicationIds'>>;

export function createClassworkSession({ meetingId, assignments, now = Date.now }: {
  meetingId: string; assignments: Store; now?: () => number;
}) {
  let accepting = true;
  // 绑定身份与占用学生名额分开：管理员手机同样绑定为本人学生（能收作业卡、查看与提交），
  // 但不进 boundStudents 去重集合，避免和普通学生手机抢同一个学生档案。
  const bindings = new Map<string, { studentId: string; occupies: boolean }>();
  const boundStudents = new Set<string>();

  function requireEnabled() {
    if (!accepting) throw new AssignmentError(404, 'CLASSWORK_DISABLED', '本场尚未开放随堂作业。');
  }

  /** 本场全部未撤回作业（最新在前）。兼容只实现了 readPublication 的轻量测试替身。 */
  function listPublications(): ClassworkPublication[] {
    if (!accepting) return [];
    const list = assignments.readPublications?.(meetingId);
    if (list) return list;
    const single = assignments.readPublication?.(meetingId);
    return single ? [single] : [];
  }

  function publication(): ClassworkPublication | undefined {
    return listPublications()[0];
  }

  function boundStudentId(participantId: string) {
    const binding = bindings.get(participantId);
    if (!binding) return null;
    if (assignments.hasStudent(binding.studentId)) return binding.studentId;
    bindings.delete(participantId);
    if (binding.occupies) boundStudents.delete(binding.studentId);
    return null;
  }

  function boundStudent(participantId: string) {
    requireEnabled();
    const studentId = boundStudentId(participantId);
    if (studentId === null) throw new AssignmentError(403, 'CLASSWORK_UNBOUND', '请先从名单选择学生档案。');
    return studentId;
  }

  /**
   * 手机端从已导入名单选择学生后直接绑定，不依赖一次性绑定码。
   * occupy 默认 true（占学生作业名额）；管理员传 occupy=false：身份照常绑定，
   * 但不占用名额、不与普通学生抢同一档案。
   */
  function bindDirect(participantId: string, studentId: string, options: { occupy?: boolean } = {}) {
    const occupy = options.occupy !== false;
    if (!assignments.hasStudent(studentId)) throw new AssignmentError(404, 'STUDENT_NOT_FOUND', '找不到该学生档案。');
    const previous = bindings.get(participantId);
    if (previous?.studentId === studentId) {
      if (occupy && !previous.occupies) {
        if (boundStudents.has(studentId)) throw new AssignmentError(409, 'CLASSWORK_ALREADY_BOUND', '该学生已在本次入口绑定。');
        bindings.set(participantId, { studentId, occupies: true });
        boundStudents.add(studentId);
      }
      return studentId;
    }
    if (occupy && boundStudents.has(studentId)) throw new AssignmentError(409, 'CLASSWORK_ALREADY_BOUND', '该学生已在本次入口绑定。');
    if (previous?.occupies) boundStudents.delete(previous.studentId);
    bindings.set(participantId, { studentId, occupies: occupy });
    if (occupy) boundStudents.add(studentId);
    return studentId;
  }

  /** 释放一台设备的学生绑定（换绑、管理员释放或旧设备超时接管时调用），让出学生作业名额。 */
  function release(participantId: string, studentId?: string) {
    const binding = bindings.get(participantId);
    if (!binding) return;
    if (studentId !== undefined && binding.studentId !== studentId) return;
    bindings.delete(participantId);
    if (binding.occupies) boundStudents.delete(binding.studentId);
  }

  return {
    boundStudentId,
    bindDirect,
    release,
    publication,
    publications: listPublications,

    status(participantId: string): ParticipantClassworkState {
      if (!accepting) return null;
      const studentId = boundStudentId(participantId);
      if (studentId === null) return { bound: false, publications: [], submittedPublicationIds: [] };
      const list = listPublications();
      return {
        bound: true,
        ...(list[0] ? { publication: list[0] } : {}),
        publications: list,
        submittedPublicationIds: assignments.submittedPublicationIds?.(meetingId, studentId) ?? [],
      };
    },

    enabled: () => accepting,

    publish(title: unknown, instructions: unknown): ClassworkPublication {
      requireEnabled();
      if (!assignments.publishClasswork) throw new AssignmentError(503, 'CLASSWORK_PUBLICATION_UNAVAILABLE', '暂无法发布作业题目。');
      return assignments.publishClasswork(meetingId, title, instructions, now());
    },

    withdraw(publicationId: unknown): void {
      requireEnabled();
      if (!assignments.withdrawClasswork) throw new AssignmentError(503, 'CLASSWORK_PUBLICATION_UNAVAILABLE', '暂无法撤回作业题目。');
      assignments.withdrawClasswork(meetingId, publicationId, now());
    },

    setEnabled(enabled: boolean) {
      accepting = enabled;
    },

    list(participantId: string, page = 1) {
      return assignments.listParticipant(meetingId, boundStudent(participantId), page);
    },

    submit(participantId: string, clientSubmissionId: unknown, title: unknown, body: unknown, publicationId?: unknown): { id: string } {
      const studentId = boundStudent(participantId);
      if (typeof clientSubmissionId !== 'string') throw new AssignmentError(400, 'INVALID_REQUEST', '作业提交编号无效。');
      const submittedAt = now();
      return publicationId === undefined
        ? assignments.createParticipant(meetingId, studentId, clientSubmissionId, title, body, submittedAt)
        : assignments.createParticipant(meetingId, studentId, clientSubmissionId, title, body, submittedAt, publicationId);
    },
  };
}
