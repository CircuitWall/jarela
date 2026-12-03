"use client";
import { api } from "@/api/client";
import type { ToolInfo } from "@/api/types";
import { unified } from "@/hooks/hookUtils";
import { useListState } from "@/hooks/useListState";

export function useTools() {
  const { items: tools, loading, error, refresh } = useListState<ToolInfo>({
    loader: () => api.tools.list({ includeDisabled: true }),
    // Any change to the available tool set; bypass the client cache for post-mutation state.
    eventName: "jarela:tools-changed",
    eventLoader: () => api.tools.list({ force: true, includeDisabled: true }),
    initialLoading: true,
  });

  return unified({ tools, loading, error }, { refresh });
}
