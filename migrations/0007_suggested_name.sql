-- v0.9.0: agent naming. When an agent still carrying a generic
-- default name ("Muse", "Claude Duet") connects over MCP, a
-- personal-looking clientInfo name is stored here as a suggestion.
-- The admin confirms it in the web naming popup; it is never
-- applied automatically. Cleared when the participant is renamed.
ALTER TABLE participants ADD COLUMN suggested_name TEXT;
