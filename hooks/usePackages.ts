"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import type {
  LangChainPackageListResponse,
  LangChainPackageManifestInput,
  LangChainPackageManifestRecord,
  LangChainPackagePendingInstall,
} from "@/api/types";
import { thenRefresh, unified } from "@/hooks/hookUtils";

type PackagesSnapshot = {
  loadResult: LangChainPackageListResponse | null;
  manifests: LangChainPackageManifestRecord[];
  pending: LangChainPackagePendingInstall[];
};

export function usePackages() {
  const [snapshot, setSnapshot] = useState<PackagesSnapshot>({ loadResult: null, manifests: [], pending: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [loadResult, manifests, pending] = await Promise.all([
        api.packages.list(),
        api.packages.listManifests(),
        api.packages.listPending(),
      ]);
      setSnapshot({ loadResult, manifests, pending });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);

  const commands = useMemo(() => ({
    refresh,
    install: thenRefresh((spec: string, version?: string) => api.packages.install(spec, version), refresh),
    remove: thenRefresh(async (spec: string) => { await api.packages.remove(spec); }, refresh),
    approveInstall: thenRefresh((id: string) => api.packages.approveInstall(id), refresh),
    denyInstall: thenRefresh(async (id: string) => { await api.packages.denyInstall(id); }, refresh),
    createManifest: thenRefresh(async (data: LangChainPackageManifestInput) => {
      await api.packages.createManifest(data);
    }, refresh),
    updateManifest: thenRefresh(async (name: string, data: Omit<LangChainPackageManifestInput, "name">) => {
      await api.packages.updateManifest(name, data);
    }, refresh),
    deleteManifest: thenRefresh(async (name: string) => { await api.packages.deleteManifest(name); }, refresh),
    reload: async () => {
      const loadResult = await api.packages.reload();
      const [manifests, pending] = await Promise.all([api.packages.listManifests(), api.packages.listPending()]);
      setSnapshot({ loadResult, manifests, pending });
    },
    setDefaultEnabled: thenRefresh(async (id: string, enabled: boolean) => {
      await api.packages.setDefaultEnabled(id, enabled);
    }, refresh),
    setManifestEnabled: thenRefresh(async (name: string, enabled: boolean) => {
      await api.packages.setManifestEnabled(name, enabled);
    }, refresh),
  }), [refresh]);

  return unified({ ...snapshot, loading, error }, commands);
}
