import { useEffect, useState } from "react";
import { serverNow } from "./api";

/** Re-renders every `intervalMs` with the current server-adjusted time. */
export function useNow(intervalMs = 250): number {
  const [now, setNow] = useState(serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
