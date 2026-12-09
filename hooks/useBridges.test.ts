// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeBatchGroup, BridgeBatchesResponse } from "@/api/types";

const mocks = vi.hoisted(() => ({
  list: vi.fn<(bridge_id: string) => Promise<BridgeBatchesResponse>>(),
}));

vi.mock("@/api/client", () => ({
  api: { bridges: { batches: { list: mocks.list } } },
}));

const { useBridgeBatches } = await import("./useBridges");

// Fixtures mirror the /api/v1/bridges/[id]/batches response shape.
function group(overrides: Partial<BridgeBatchGroup> = {}): BridgeBatchGroup {
  return {
    bridge_id: "bridge-1",
    route_id: "route-1",
    remote_jid: "15551234567@s.whatsapp.net",
    sender_name: "Ada",
    count: 2,
    chars: 120,
    estimated_tokens: 30,
    first_received_at: "2026-12-09T10:00:00.000Z",
    flush_at: "2026-12-09T11:00:00.000Z",
    ...overrides,
  };
}

const groupA = group({ bridge_id: "bridge-a", sender_name: "Ada" });
const groupB = group({ bridge_id: "bridge-b", sender_name: "Grace" });

describe("useBridgeBatches", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.list.mockReset();
    mocks.list.mockResolvedValue({ groups: [] });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("issues no request and returns no groups when the bridge id is null", async () => {
    const { result } = renderHook(() => useBridgeBatches(null));

    await act(async () => { await result.current.refresh(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(mocks.list).not.toHaveBeenCalled();
    expect(result.current.groups).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fetches immediately and then polls on the interval", async () => {
    mocks.list
      .mockResolvedValueOnce({ groups: [groupA] })
      .mockResolvedValueOnce({ groups: [groupB] });

    const { result } = renderHook(() => useBridgeBatches("bridge-1", 1_000));

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.list).toHaveBeenCalledWith("bridge-1");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.groups).toEqual([groupA]);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenLastCalledWith("bridge-1");
    expect(result.current.groups).toEqual([groupB]);
  });

  it("clears the polling timer on unmount", async () => {
    mocks.list.mockResolvedValue({ groups: [groupA] });
    const { unmount } = renderHook(() => useBridgeBatches("bridge-1", 1_000));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it("drops a late response for the previous bridge", async () => {
    let resolveFirst!: (response: BridgeBatchesResponse) => void;
    const firstRequest = new Promise<BridgeBatchesResponse>((resolve) => { resolveFirst = resolve; });
    mocks.list
      .mockReturnValueOnce(firstRequest)
      .mockResolvedValueOnce({ groups: [groupB] });

    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useBridgeBatches(id),
      { initialProps: { id: "bridge-a" as string | null } },
    );
    expect(mocks.list).toHaveBeenLastCalledWith("bridge-a");

    rerender({ id: "bridge-b" });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenLastCalledWith("bridge-b");
    expect(result.current.groups).toEqual([groupB]);

    await act(async () => {
      resolveFirst({ groups: [groupA] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.groups).toEqual([groupB]);
  });

  it("keeps the last known groups when a poll fails and keeps polling", async () => {
    mocks.list
      .mockResolvedValueOnce({ groups: [groupA] })
      .mockRejectedValueOnce(new Error("Synthetic network failure"))
      .mockResolvedValueOnce({ groups: [groupB] });

    const { result } = renderHook(() => useBridgeBatches("bridge-1", 1_000));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.groups).toEqual([groupA]);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(result.current.groups).toEqual([groupA]);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(result.current.groups).toEqual([groupB]);
  });

  it("refresh fetches once and keeps a stable identity across rerenders", async () => {
    mocks.list
      .mockResolvedValueOnce({ groups: [groupA] })
      .mockResolvedValueOnce({ groups: [groupB] });

    const { result, rerender } = renderHook(
      ({ intervalMs }: { intervalMs: number }) => useBridgeBatches("bridge-1", intervalMs),
      { initialProps: { intervalMs: 5_000 } },
    );
    const refresh = result.current.refresh;
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.groups).toEqual([groupA]);

    await act(async () => { await result.current.refresh(); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenLastCalledWith("bridge-1");
    expect(result.current.groups).toEqual([groupB]);

    rerender({ intervalMs: 10_000 });
    expect(result.current.refresh).toBe(refresh);
  });
});
