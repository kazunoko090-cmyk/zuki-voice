-- Zuki Voice の記録（4週間で消す）と、毎週の見直しで自動で入れた辞書
CREATE TABLE IF NOT EXISTS uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,          -- ISO 時刻（UTC）
  kind TEXT NOT NULL,        -- 't' 文字起こし / 'p' 整え
  ms INTEGER,                -- サーバーの中でかかった時間
  bytes INTEGER,             -- 't' の音声の大きさ
  raw TEXT,                  -- 'p' の入力（聞き取った文）
  out TEXT,                  -- 'p' の出力（入力した文）
  engine TEXT
);
CREATE INDEX IF NOT EXISTS uses_at ON uses(at);

CREATE TABLE IF NOT EXISTS auto_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  r TEXT NOT NULL,
  w TEXT NOT NULL,
  ctx TEXT,
  added_at TEXT NOT NULL,
  example TEXT,
  why TEXT,
  fix REAL,                  -- Jev「直すべき誤変換か」の確からしさ
  harm REAL,                 -- Jev「正しい言葉まで変えてしまうか」の確からしさ
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  items TEXT NOT NULL,       -- JSON：番号つきの候補（added / held）
  message TEXT
);
