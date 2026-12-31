-- 提问作者头像快照：提交时由服务端按学生 / 参与者身份计算写入，展示只读。
-- 老库由 interaction-store 运行时用 PRAGMA table_info 检查后补列，保证重复执行幂等。
ALTER TABLE interaction_questions ADD COLUMN author_avatar TEXT;
