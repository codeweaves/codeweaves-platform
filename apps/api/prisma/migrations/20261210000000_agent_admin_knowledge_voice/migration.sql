-- platform.agent_admin administers whole agents, but it was never granted the
-- knowledge base, file upload or voice catalog permissions. It could open the
-- Prompt section and not save the knowledge base, and the Voice section was
-- hidden. These complete the role; no other role changes.

INSERT INTO "role_permissions" ("role_key", "permission_key") VALUES
  ('platform.agent_admin', 'AgentKnowledge:Read'),
  ('platform.agent_admin', 'AgentKnowledge:Update'),
  ('platform.agent_admin', 'AgentKnowledge:Delete'),
  ('platform.agent_admin', 'File:Create'),
  ('platform.agent_admin', 'File:Delete'),
  ('platform.agent_admin', 'Voice:Read')
ON CONFLICT DO NOTHING;
