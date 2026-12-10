-- An analyst reads analytics and conversations, not the leads. Collected data
-- is granted by org.owner and by the org.agent_data_capture add-on, so
-- removing that add-on from a person now really removes the Collected Data
-- page for them.
DELETE FROM "role_permissions"
WHERE "role_key" = 'org.analyst' AND "permission_key" = 'CollectedData:Read';
