-- 毎週の見直しが自動で変える設定（例：whisper_parallel＝文字起こしを同時に頼む本数）
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE reviews ADD COLUMN speed TEXT;  -- JSON：その週の速さと、自動で変えたこと
