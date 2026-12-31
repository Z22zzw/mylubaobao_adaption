CREATE TABLE IF NOT EXISTS meeting_recordings (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('recording', 'paused', 'stopped', 'interrupted')),
  owner_id TEXT,
  generation INTEGER NOT NULL CHECK (generation > 0),
  next_sequence INTEGER NOT NULL CHECK (next_sequence >= 0),
  lease_until INTEGER,
  byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
  started_at INTEGER,
  ended_at INTEGER,
  span_started_at INTEGER,
  last_chunk_ended_at INTEGER,
  gap_started_at INTEGER,
  gap_reason TEXT CHECK (gap_reason IN ('paused', 'interrupted', 'unconfirmed-tail')),
  CHECK ((owner_id IS NULL) = (lease_until IS NULL)),
  CHECK ((gap_started_at IS NULL) = (gap_reason IS NULL))
) STRICT;

CREATE TABLE IF NOT EXISTS recording_chunks (
  ordinal INTEGER PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meeting_recordings(meeting_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  digest TEXT NOT NULL,
  pcm BLOB NOT NULL CHECK (length(pcm) BETWEEN 2 AND 64000 AND length(pcm) % 2 = 0),
  UNIQUE (meeting_id, generation, sequence)
) STRICT;

CREATE INDEX IF NOT EXISTS recording_chunks_order ON recording_chunks (meeting_id, ordinal);

CREATE TABLE IF NOT EXISTS recording_gaps (
  ordinal INTEGER PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meeting_recordings(meeting_id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL CHECK (ended_at > started_at),
  reason TEXT NOT NULL CHECK (reason IN ('paused', 'interrupted', 'unconfirmed-tail'))
) STRICT;

CREATE INDEX IF NOT EXISTS recording_gaps_order ON recording_gaps (meeting_id, ordinal);
