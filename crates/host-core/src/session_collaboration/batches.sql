-- Only Host-generated receipts are enrolled. The first receipt's UUID is the
-- stable dispatch key, even if its sender cancels that receipt before claim.
CREATE TABLE IF NOT EXISTS completion_batch_members (
  arrival INTEGER PRIMARY KEY,
  receipt_id TEXT NOT NULL UNIQUE REFERENCES session_collaboration_messages(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_completion_batch_members ON completion_batch_members(batch_id, arrival);
DROP INDEX IF EXISTS idx_session_collaboration_turn;
CREATE UNIQUE INDEX IF NOT EXISTS idx_collaboration_single_turn ON session_collaboration_messages(turn_id)
  WHERE turn_id IS NOT NULL AND kind <> 'completion';
CREATE INDEX IF NOT EXISTS idx_collaboration_bound_turn ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_collaboration_queued_receipts ON session_collaboration_messages(target_session_id)
  WHERE kind='completion' AND status='queued';
