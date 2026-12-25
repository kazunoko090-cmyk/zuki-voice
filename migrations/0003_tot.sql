-- 受け取ってから返すまでの全部の時間（ms）。ms は AI を呼んでいる間だけなので、D1 を読む分などの遅れを分けて見るため（2026-12-25）
ALTER TABLE uses ADD COLUMN tot INTEGER;
