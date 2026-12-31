/**
 * 档案库「课堂作业 / 学习生」Excel 导出契约。
 *
 * 数据真实性：只导出学生手机端真实提交的记录，与名单总览同源。
 * - 课堂作业：只认 participant_assignment_submissions 关联的记录。
 * - 学习生：只认 learner_submissions。
 * 单体导出 = 指定学生的全部提交；批量导出 = 全部学生的全部提交。
 * 行粒度：一行一条提交记录。
 */

export const assignmentExportColumns = ['姓名', '班级', '会议', '作业标题', '作业正文', '提交时间'] as const;
export const learnerExportColumns = ['姓名', '班级', '会议', '学到了什么', '习得了什么', '学习感受', '更新时间'] as const;

import type { AvatarAsset } from './avatars.ts';

/** 档案库提交卡片一页的份数（卡片流分页加载，解除早期 500 条硬截断）。 */
export const submissionStreamPageSize = 24;

/** 一条课堂作业提交导出记录（正文为手机端原文）。 */
export interface AssignmentExportRow {
  id: string;
  meetingId: string;
  name: string;
  className: string;
  meetingTitle: string;
  title: string;
  body: string;
  submittedAt: number;
  /** 提交人稳定头像（由学生档案编号哈希，与现场互动头像同源）。 */
  avatar: AvatarAsset;
}

/** 一条学习生提交导出记录（三项为手机端原文）。 */
export interface LearnerExportRow {
  studentId: string;
  meetingId: string;
  name: string;
  className: string;
  meetingTopic: string;
  learned: string;
  acquired: string;
  reflection: string;
  updatedAt: number;
}

/** 卡片流分页响应：items 按提交时间倒序，total 为当前范围内的总份数。 */
export interface SubmissionStreamPage<Row> {
  items: Row[];
  total: number;
  page: number;
  pageSize: number;
}

/** 课堂作业按课堂归档的一个分组：同一场课堂（会议）下的全部学生提交。 */
export interface AssignmentClassGroup {
  meetingId: string;
  meetingTitle: string;
  count: number;
  lastSubmittedAt: number;
}

export type AssignmentStreamPage = SubmissionStreamPage<AssignmentExportRow>;
export type LearnerStreamPage = SubmissionStreamPage<LearnerExportRow>;
