"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WidgetTheme } from "@repo/validation";
import { useApiClient } from "@/lib/api-client";

interface ThemeResponse {
  config: WidgetTheme;
  version: number;
}

/**
 * Every theme write carries the version the editor loaded. The API answers 409
 * when someone else saved in between, instead of silently overwriting them.
 */
export function useUpdateAgentTheme() {
  const api = useApiClient();
  const queryClient = useQueryClient();

  return useMutation<
    ThemeResponse,
    Error,
    { agentId: string; config: WidgetTheme; expectedVersion: number }
  >({
    mutationFn: ({ agentId, config, expectedVersion }) =>
      api.put(
        `/agents/${agentId}/theme?expectedVersion=${expectedVersion}`,
        config,
      ),
    onSuccess: (_, { agentId }) => {
      queryClient.invalidateQueries({ queryKey: ["agent-theme", agentId] });
    },
  });
}

export function useResetAgentTheme() {
  const api = useApiClient();
  const queryClient = useQueryClient();

  return useMutation<
    ThemeResponse,
    Error,
    { agentId: string; expectedVersion: number }
  >({
    mutationFn: ({ agentId, expectedVersion }) =>
      api.post(
        `/agents/${agentId}/theme/reset?expectedVersion=${expectedVersion}`,
      ),
    onSuccess: (_, { agentId }) => {
      queryClient.invalidateQueries({ queryKey: ["agent-theme", agentId] });
    },
  });
}
