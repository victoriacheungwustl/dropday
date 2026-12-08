import { useCallback, useEffect, useState } from "react";
import type { EventInfo } from "../../../worker/src/shared/types";
import { adminPassword, api, ApiRequestError } from "../lib/api";
import { clock } from "../lib/format";
import { useNow } from "../lib/useNow";
import { Header } from "../components/Header";
import { DEFAULT_EVENT_ID, navigate } from "../App";

interface Stats {
  event: EventInfo;
  queue: { waiting: number; active: number; done: number; expired: number; drawn: boolean };
  inventory: { open: number; held: number; sold: number; orders: number; unsyncedOrders: number; sockets: number; holdMs: number; version: number };
  d1Orders: number;
}

/** Demo controls behind a shared password. A real admin would sit behind SSO and an audit log. */
export function Admin() {
  const [unlocked, setUnlocked] = useState(adminPassword.get() !== "");
  if (!unlocked) return <AdminLogin onUnlock={() => setUnlocked(true)} />;
  return <AdminDashboard onLocked={() => setUnlocked(false)} />;
}

function AdminLogin({ onUnlock }: { onUnlock: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    adminPassword.set(password);
    try {
      await api("GET", "/admin/check");
      onUnlock();
    } catch (err) {
      adminPassword.set(null);
      setError(err instanceof ApiRequestError ? err.message : "Couldn't check the password.");
    }
  }

  return (
    <div className="page page-light">
      <Header />
      <main className="container narrow">
        <form className="card" onSubmit={submit}>
          <h1>Admin</h1>
          <p className="muted">Enter the admin password to see live counts and demo controls.</p>
          {error && <p className="error" role="alert">{error}</p>}
          <label className="field">
            <span>Password</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="current-password" />
          </label>
          <button className="btn btn-primary" disabled={!password}>Unlock</button>
        </form>
      </main>
    </div>
  );
}

function AdminDashboard({ onLocked }: { onLocked: () => void }) {
  const [eventId, setEventId] = useState(DEFAULT_EVENT_ID);
  const [stats, setStats] = useState<Stats | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [name, setName] = useState("Midnight Static — Live");
  const [venue, setVenue] = useState("The Foundry Arena");
  const [maxActive, setMaxActive] = useState(100);
  const now = useNow(500);

  const refresh = useCallback(async () => {
    try {
      setStats(await api<Stats>("GET", `/admin/events/${encodeURIComponent(eventId)}/stats`));
    } catch (err) {
      setStats(null);
      if (err instanceof ApiRequestError && (err.code === "ADMIN_UNAUTHORIZED" || err.code === "ADMIN_DISABLED")) {
        adminPassword.set(null);
        onLocked();
        return;
      }
      if (err instanceof ApiRequestError && err.status === 404) setMessage("This event doesn't exist yet. Create it below.");
    }
  }, [eventId, onLocked]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 2000);
    return () => clearInterval(id);
  }, [refresh]);

  async function run(label: string, method: string, path: string, body?: unknown) {
    try {
      await api(method, `/admin/events/${encodeURIComponent(eventId)}${path}`, { body });
      setMessage(`${label} ✓`);
      refresh();
    } catch (err) {
      setMessage(`${label} failed: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }

  // Show the event's real max-active value once it loads (and when switching events).
  const storedMaxActive = stats?.event.maxActive;
  useEffect(() => {
    if (storedMaxActive !== undefined) setMaxActive(storedMaxActive);
  }, [storedMaxActive, eventId]);

  const onSaleIn = stats ? stats.event.onSaleAt - now : 0;

  return (
    <div className="page page-light">
      <Header />
      <main className="container admin">
        <h1>Admin</h1>
        <p className="muted">Demo controls. Counts refresh every 2 seconds.</p>
        {message && <p className="notice" role="status">{message}</p>}

        <section className="card">
          <label className="field">
            <span>Event ID</span>
            <input value={eventId} onChange={(e) => setEventId(e.target.value.trim() || DEFAULT_EVENT_ID)} />
          </label>
          {stats && (
            <p>
              <strong>{stats.event.name}</strong> · {stats.event.venue} ·{" "}
              {onSaleIn > 0 ? `on sale in ${clock(onSaleIn)}` : "on sale now"} · holds{" "}
              {Math.round(stats.inventory.holdMs / 1000)}s · max active {stats.event.maxActive} ·{" "}
              <a href={`/e/${eventId}`} onClick={(e) => { e.preventDefault(); navigate(`/e/${eventId}`); }}>
                open event page →
              </a>
            </p>
          )}
        </section>

        {stats && (
          <section className="stats-grid" aria-label="Live counts">
            <Stat label="In line" value={stats.queue.waiting} />
            <Stat label="Active (in seat map)" value={stats.queue.active} />
            <Stat label="Held" value={stats.inventory.held} />
            <Stat label="Sold" value={stats.inventory.sold} />
            <Stat label="Open" value={stats.inventory.open} />
            <Stat label="Orders (DO)" value={stats.inventory.orders} />
            <Stat label="Orders (D1)" value={stats.d1Orders} hint={stats.inventory.unsyncedOrders ? `${stats.inventory.unsyncedOrders} syncing` : undefined} />
            <Stat label="Live sockets" value={stats.inventory.sockets} />
          </section>
        )}

        <section className="card admin-actions">
          <h2>Controls</h2>
          <div className="button-row">
            <button className="btn btn-primary" onClick={() => run("On-sale set to now + 30s", "POST", "/onsale", { inSeconds: 30 })} disabled={!stats}>
              Set on-sale to now + 30s
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => run(`Demo mode ${stats?.event.demoMode ? "off" : "on"}`, "POST", "/demo", { enabled: !stats?.event.demoMode })}
              disabled={!stats}
              aria-pressed={stats?.event.demoMode ?? false}
            >
              Demo mode (60s holds): {stats?.event.demoMode ? "ON" : "OFF"}
            </button>
          </div>
          <div className="button-row">
            <label className="field inline">
              <span>Max active shoppers</span>
              <input type="number" min={1} value={maxActive} onChange={(e) => setMaxActive(Number(e.target.value))} />
            </label>
            <button className="btn btn-ghost" onClick={() => run("Max active updated", "POST", "/max-active", { maxActive })} disabled={!stats}>
              Apply
            </button>
          </div>
        </section>

        <section className="card">
          <h2>Create / reset event</h2>
          <p className="muted">Clears the line, all holds and all orders, and regenerates the venue. On-sale is set to 60s from now.</p>
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="field">
            <span>Venue</span>
            <input value={venue} onChange={(e) => setVenue(e.target.value)} />
          </label>
          <button
            className="btn btn-danger"
            onClick={() => run("Event reset", "POST", "/reset", { name, venue, maxActive, demoMode: stats?.event.demoMode ?? false, onSaleInSec: 60 })}
          >
            {stats ? "Reset event" : "Create event"}
          </button>
        </section>
      </main>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="stat">
      <span className="stat-value">{value.toLocaleString()}</span>
      <span className="stat-label">{label}</span>
      {hint && <span className="stat-hint">{hint}</span>}
    </div>
  );
}
