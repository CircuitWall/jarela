"use client";
import { useCallback, useMemo } from "react";
import { api } from "@/api/client";
import type { ModelConfig, ModelConfigIn, TaskAssignment, ToolPolicy } from "@/api/types";
import { thenRefresh, unified } from "@/hooks/hookUtils";
import { useListState } from "@/hooks/useListState";

export function useModels() {
  const modelList = useListState<ModelConfig>({
    loader: () => api.models.list(),
    eventName: "jarela:models-changed",
  });
  const assignmentList = useListState<TaskAssignment>({
    loader: () => api.tasks.list(),
    eventName: "jarela:models-changed",
  });
  const { items: models, refresh: refreshModels } = modelList;
  const { items: assignments, setItems: setAssignments, refresh: refreshAssignments } = assignmentList;

  const refresh = useCallback(async () => {
    await Promise.all([refreshModels(), refreshAssignments()]);
  }, [refreshAssignments, refreshModels]);

  const commands = useMemo(() => ({
    refresh,
    create: thenRefresh((name: string, data: ModelConfigIn) => api.models.create(name, data), refreshModels),
    update: thenRefresh((name: string, data: ModelConfigIn) => api.models.update(name, data), refreshModels),
    setDefault: thenRefresh((name: string) => api.models.patch(name, { is_default: true }), refreshModels),
    setEnabled: thenRefresh((name: string, enabled: boolean) => api.models.patch(name, { enabled }), refreshModels),
    remove: async (name: string): Promise<void> => {
      await api.models.delete(name);
      await refreshModels();
      setAssignments((p) => p.filter((x) => x.model_config_name !== name));
    },
    assign: async (agent_id: string, model_config_name: string, tool_policy?: ToolPolicy) => {
      const a = await api.tasks.assign(agent_id, model_config_name, tool_policy);
      setAssignments((p) => {
        const exists = p.find((x) => x.agent_id === agent_id);
        return exists ? p.map((x) => (x.agent_id === agent_id ? a : x)) : [...p, a];
      });
      return a;
    },
    unassign: async (agent_id: string) => {
      await api.tasks.unassign(agent_id);
      setAssignments((p) => p.filter((x) => x.agent_id !== agent_id));
    },
  }), [refresh, refreshModels, setAssignments]);

  const state = {
    models,
    assignments,
    loading: modelList.loading || assignmentList.loading,
    error: modelList.error ?? assignmentList.error,
  };
  return unified(state, commands);
}
