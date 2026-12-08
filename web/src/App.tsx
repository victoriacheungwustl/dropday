import { useEffect, useState } from "react";
import { EventFlow } from "./pages/EventFlow";
import { Admin } from "./pages/Admin";

export const DEFAULT_EVENT_ID = "midnight-static";

/** A tiny path router: three routes don't justify a routing library. */
export function navigate(path: string) {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function App() {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (path.startsWith("/admin")) return <Admin />;
  const match = path.match(/^\/e\/([^/]+)/);
  const eventId = match ? decodeURIComponent(match[1]) : DEFAULT_EVENT_ID;
  return <EventFlow key={eventId} eventId={eventId} />;
}
