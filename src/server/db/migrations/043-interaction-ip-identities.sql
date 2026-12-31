-- 同 IP 扫码免二次输入：记录同一来源 IP 上最近一次已确认身份（姓名 / 学生绑定）的 token 摘要。
-- 仅局域网互动入口使用（来源 IP 为设备真实局域网地址）；关闭入口或清理会议时随身份表一并清除。
CREATE TABLE IF NOT EXISTS interaction_ip_identities (
  scope TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  token_digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, meeting_id, ip)
) STRICT;
