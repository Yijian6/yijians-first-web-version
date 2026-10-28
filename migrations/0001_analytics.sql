-- 第一方匿名统计。设计见 AGENTS.md「数据统计」。
-- 不存 IP、不存 cookie：vday 是服务端按天轮换的哈希，跨天无法关联；vid 是访客本地的随机 ID。

-- 原始事件：一行一个事件，看板的所有统计都从这里现算
CREATE TABLE events (
  id      INTEGER PRIMARY KEY,
  ts      INTEGER NOT NULL,   -- 服务器时间，毫秒
  day     TEXT    NOT NULL,   -- Asia/Shanghai 日期 YYYY-MM-DD
  type    TEXT    NOT NULL,   -- view / read（第二期起还有 click / action / boot / error / img-fail）
  path    TEXT    NOT NULL,   -- 规范化站点路径：/、/work、/mc/csapp/、/mc/csapp/shell-code
  zone    TEXT,               -- 点击区域
  target  TEXT,               -- 点击目标
  value   INTEGER,            -- read：最大阅读深度 %
  dur     INTEGER,            -- read：有效阅读毫秒数
  ref     TEXT,               -- 来源域名（只存 host）
  src     TEXT,               -- ?from= 分享标记
  vday    TEXT    NOT NULL,   -- 当天访客哈希
  vid     TEXT,               -- 匿名回访 ID
  sid     TEXT,               -- 标签页会话 ID
  pv      TEXT,               -- 单次页面浏览 ID
  ctx     TEXT,               -- wechat / browser
  device  TEXT,               -- phone / tablet / desktop
  country TEXT
);
CREATE INDEX idx_events_day_type ON events(day, type);
CREATE INDEX idx_events_path_day ON events(path, day);
CREATE INDEX idx_events_vday_ts ON events(vday, ts);

-- 公开阅读数的去重：同一访客同一天同一篇只算一次。只保留最近两天。
CREATE TABLE read_dedupe (
  path TEXT NOT NULL,
  day  TEXT NOT NULL,
  vday TEXT NOT NULL,
  PRIMARY KEY (path, day, vday)
) WITHOUT ROWID;

-- 公开阅读数 + 页面元数据（标题、约 N 分钟都取自真实 HTML）
CREATE TABLE view_counts (
  path       TEXT PRIMARY KEY,
  title      TEXT,
  est_min    INTEGER,
  reads      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 看板登录防爆破
CREATE TABLE login_attempts (
  vday TEXT    NOT NULL,
  ts   INTEGER NOT NULL
);
CREATE INDEX idx_login_attempts ON login_attempts(vday, ts);
