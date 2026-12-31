/**
 * 档案库「学生提交总览」契约。
 *
 * 数据真实性：名单只统计学生手机端真实提交的记录。
 * - 课堂作业只认 participant_assignment_submissions 关联的记录（后台手工 create 不写这张表）。
 * - 学习生只认 learner_submissions（仅手机端 save 可写）。
 * 一人一条，显示提交份数与最近提交时间；点开再看该学生的提交详情。
 */

export interface SubmissionRosterStudent {
  studentId: string;
  name: string;
  className: string;
  submittedCount: number;
  lastSubmittedAt: number | null;
}

export interface SubmissionRosterPage {
  items: SubmissionRosterStudent[];
  total: number;
  page: number;
  pageSize: number;
}

export const submissionRosterPageSize = 30;
