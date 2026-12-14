-- Selects the inference implementation behind a group_type='gemini' key.
-- crag keeps the existing hosted Gemini scheduler; agy routes through the
-- official Antigravity CLI on this controller.
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS gemini_channel TEXT NOT NULL DEFAULT 'crag';

