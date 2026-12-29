ALTER TABLE native_sessions ADD COLUMN model TEXT CHECK(length(model) BETWEEN 1 AND 256);
CREATE TRIGGER native_session_model_immutable
BEFORE UPDATE OF model ON native_sessions
WHEN NEW.model IS NOT OLD.model
BEGIN
  SELECT RAISE(ABORT, 'Native session model cannot change');
END;
