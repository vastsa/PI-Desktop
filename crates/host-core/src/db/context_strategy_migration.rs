pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS context_strategy_cache (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    api_version INTEGER NOT NULL,
    revision TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(session_id, plugin_id, strategy_id, api_version)
);
CREATE TRIGGER IF NOT EXISTS context_cache_delete AFTER DELETE ON messages BEGIN
    DELETE FROM context_strategy_cache WHERE session_id = OLD.session_id;
END;
CREATE TRIGGER IF NOT EXISTS context_cache_edit AFTER UPDATE OF text, role ON messages
WHEN (OLD.role = 'user' AND OLD.text IS NOT NEW.text) OR OLD.role IS NOT NEW.role BEGIN
    DELETE FROM context_strategy_cache WHERE session_id = OLD.session_id;
END;";
