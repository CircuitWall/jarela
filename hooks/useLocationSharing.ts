"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { unified } from "@/hooks/hookUtils";

// With consent, posts a geolocation fix and keeps it fresh via watchPosition.
// Privacy: nothing is requested or sent without `consent`; revoking consent clears the
// stored coordinates server-side; high accuracy is opt-in.
export function useLocationSharing(
  consent: boolean,
  opts?: { highAccuracy?: boolean },
) {
  const lastPostedAt = useRef(0);
  const [watching, setWatching] = useState(false);
  const [lastPostedAtMs, setLastPostedAtMs] = useState<number | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const clearSharedLocation = useCallback(async () => {
    try {
      await api.profile.clearLocation();
      setLastError(null);
    } catch (err) {
      setLastError(String(err));
    }
  }, []);

  useEffect(() => {
    if (!consent) {
      setWatching(false);
      void clearSharedLocation();
      return;
    }
    if (typeof navigator === "undefined" || !navigator.geolocation) return;

    const post = async (pos: GeolocationPosition) => {
      // Throttle: don't hammer the server faster than once every 30s.
      const t = Date.now();
      if (t - lastPostedAt.current < 30_000) return;
      lastPostedAt.current = t;
      setLastPostedAtMs(t);
      try {
        await api.profile.updateLocation({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy_m: pos.coords.accuracy,
        });
        setLastError(null);
      } catch (err) {
        setLastError(String(err));
        console.warn("[location] post failed:", err);
      }
    };

    const onError = (err: GeolocationPositionError) => {
      setLastError(err.message);
      console.warn("[location] geolocation error:", err.code, err.message);
    };

    // One-shot first fix (fast), then a watcher for updates.
    const enableHighAccuracy = opts?.highAccuracy ?? false;
    navigator.geolocation.getCurrentPosition(post, onError, { enableHighAccuracy, maximumAge: 60_000, timeout: 15_000 });
    setWatching(true);
    const watchId = navigator.geolocation.watchPosition(post, onError, { enableHighAccuracy, maximumAge: 60_000 });
    return () => {
      setWatching(false);
      navigator.geolocation.clearWatch(watchId);
    };
  }, [clearSharedLocation, consent, opts?.highAccuracy]);

  return unified({ consent, watching, lastPostedAt: lastPostedAtMs, lastError }, { clearSharedLocation });
}
