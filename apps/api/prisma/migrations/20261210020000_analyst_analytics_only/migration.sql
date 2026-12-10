-- An analyst works with numbers and charts. A transcript holds whatever the
-- visitor typed, often a name, phone or email, so conversation access made the
-- removal of CollectedData:Read (20261210010000) only half effective.
-- The Analytics page, its Conversations tab (counts only) and the export stay.
DELETE FROM "role_permissions"
WHERE "role_key" = 'org.analyst' AND "permission_key" = 'ChatSession:Read';

-- Shown next to the checkbox in the invite and edit-roles dialogs.
UPDATE "roles"
SET "description" = 'Read and export analytics'
WHERE "key" = 'org.analyst';
