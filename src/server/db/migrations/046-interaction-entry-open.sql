-- 公网入口「开启」状态持久化：进程重启（含重新发布）后，若主持人未主动关闭入口，
-- 启动时自动恢复 active 会话、二维码版本与手机绑定，避免已加入手机失联、作业提醒不显示。
ALTER TABLE interaction_entries ADD COLUMN open INTEGER NOT NULL DEFAULT 0;
-- 历史行无法区分「主动关闭」与「进程重启」：未 closed 的公网入口按开启处理，一次迁移到位。
UPDATE interaction_entries SET open = 1 WHERE scope = 'public' AND closed = 0;
