import { DurableObject } from "cloudflare:workers";
import { signAdmission } from "./engine/token";
import { estimateWaitSeconds, shuffle } from "./engine/queue-logic";
import { requireSecret, type Env } from "./env";
import type { QueueStatus } from "./shared/types";

/**
 * QueueDO: the virtual waiting room for one event.
 *
 * - Joined before on-sale  -> "early". At on-sale they're shuffled into a random order
 *   (a lottery), so being fastest to click doesn't matter.
 * - Joined after on-sale   -> back of the line, in arrival order.
 * - At most `maxActive` users are admitted to the seat map at once. When someone
 *   checks out, leaves, or their admission window ends, the next people are let in.
 *
 * Clients poll `status` every ~3s. Admission is evaluated lazily during those polls
 * (throttled to once a second), so no timer is needed: while anyone is waiting,
 * someone is polling.
 */

interface QueueConfig {
  eventId: string;
  onSaleAt: number;
  maxActive: number;
  admissionMs: number;
}

const ADMIT_THROTTLE_MS = 1000;
const RATE_WINDOW_MS = 120_000;

export class QueueDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private config: QueueConfig | null = null;
  private lastAdmitRun = 0;
  private recentAdmissionsPerSec = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS line (
        user_id TEXT PRIMARY KEY,
        ticket INTEGER,                 -- position order; NULL for early joiners until the draw
        joined_at INTEGER NOT NULL,
        status TEXT NOT NULL,           -- waiting | active | done | expired
        admitted_at INTEGER,
        admission_expires_at INTEGER)`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_line_status_ticket ON line(status, ticket)`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_line_admitted ON line(admitted_at)`);
      this.config = this.readConfig();
    });
  }

  // ---------------------------------------------------------------- admin

  async reset(config: QueueConfig): Promise<void> {
    this.sql.exec("DELETE FROM line");
    this.sql.exec("DELETE FROM meta");
    this.writeMeta("config", JSON.stringify(config));
    this.writeMeta("drawn", 0);
    this.writeMeta("nextTicket", 1);
    this.config = config;
    this.lastAdmitRun = 0;
  }

  async configure(update: Partial<Omit<QueueConfig, "eventId">>): Promise<QueueConfig> {
    const config = { ...this.mustConfig(), ...update };
    this.writeMeta("config", JSON.stringify(config));
    this.config = config;

    // Moving on-sale back into the future re-opens the lottery: everyone still
    // waiting becomes an "early" joiner again and gets re-drawn at the new time.
    if (update.onSaleAt !== undefined && update.onSaleAt > Date.now()) {
      this.sql.exec("UPDATE line SET ticket = NULL WHERE status = 'waiting'");
      this.writeMeta("drawn", 0);
    }
    this.lastAdmitRun = 0;
    return config;
  }

  async stats(): Promise<{ waiting: number; active: number; done: number; expired: number; drawn: boolean; config: QueueConfig | null }> {
    if (this.config) {
      this.runDrawIfDue(Date.now());
      this.admitIfDue(Date.now(), true);
    }
    const counts = { waiting: 0, active: 0, done: 0, expired: 0 };
    for (const row of this.sql.exec("SELECT status, COUNT(*) AS n FROM line GROUP BY status")) {
      counts[row.status as keyof typeof counts] = row.n as number;
    }
    return { ...counts, drawn: this.readMeta("drawn") === "1", config: this.config };
  }

  // ---------------------------------------------------------------- user

  async join(userId: string): Promise<QueueStatus> {
    const now = Date.now();
    const config = this.mustConfig();
    this.runDrawIfDue(now);

    const existing = this.sql.exec("SELECT status FROM line WHERE user_id = ?", userId).toArray()[0];
    // Joining again while waiting or active is a no-op: refreshing the page never loses your place.
    if (!existing || existing.status === "done" || existing.status === "expired") {
      const ticket = now >= config.onSaleAt ? this.takeTicket() : null;
      this.sql.exec(
        `INSERT OR REPLACE INTO line (user_id, ticket, joined_at, status, admitted_at, admission_expires_at)
         VALUES (?, ?, ?, 'waiting', NULL, NULL)`,
        userId, ticket, now,
      );
    }
    return this.status(userId);
  }

  async status(userId: string): Promise<QueueStatus> {
    const now = Date.now();
    const config = this.mustConfig();
    this.runDrawIfDue(now);
    this.admitIfDue(now);

    const base = { serverNow: now, onSaleAt: config.onSaleAt };
    const row = this.sql.exec("SELECT * FROM line WHERE user_id = ?", userId).toArray()[0];
    if (!row) return { state: "not_in_line", ...base };

    if (row.status === "active") {
      const admissionExpiresAt = row.admission_expires_at as number;
      if (admissionExpiresAt <= now) return { state: "expired", ...base };
      const token = await signAdmission(
        { eventId: config.eventId, userId, exp: admissionExpiresAt },
        requireSecret(this.env),
      );
      return { state: "admitted", ...base, token, admissionExpiresAt };
    }
    if (row.status === "done") return { state: "done", ...base };
    if (row.status === "expired") return { state: "expired", ...base };

    if (row.ticket === null) return { state: "before_sale", ...base };
    const ahead = this.sql
      .exec("SELECT COUNT(*) AS n FROM line WHERE status = 'waiting' AND ticket < ?", row.ticket)
      .one().n as number;
    const position = ahead + 1;
    return {
      state: "waiting",
      ...base,
      position,
      estimatedWaitSec: estimateWaitSeconds(position, this.recentAdmissionsPerSec, config.maxActive, config.admissionMs),
    };
  }

  /** Called after a successful checkout, or when the user leaves. Frees their slot for the next person. */
  async finish(userId: string): Promise<void> {
    this.sql.exec("UPDATE line SET status = 'done' WHERE user_id = ? AND status IN ('waiting', 'active')", userId);
    this.lastAdmitRun = 0;
  }

  // ---------------------------------------------------------------- internals

  /** The on-sale lottery: shuffle everyone who joined early into tickets 1..N. Runs exactly once. */
  private runDrawIfDue(now: number): void {
    const config = this.mustConfig();
    if (now < config.onSaleAt || this.readMeta("drawn") === "1") return;

    const early = this.sql
      .exec("SELECT user_id FROM line WHERE status = 'waiting' AND ticket IS NULL")
      .toArray()
      .map((r) => r.user_id as string);
    for (const userId of shuffle(early)) {
      this.sql.exec("UPDATE line SET ticket = ? WHERE user_id = ?", this.takeTicket(), userId);
    }
    this.writeMeta("drawn", 1);
  }

  private admitIfDue(now: number, force = false): void {
    const config = this.mustConfig();
    if (now < config.onSaleAt) return;
    if (!force && now - this.lastAdmitRun < ADMIT_THROTTLE_MS) return;
    this.lastAdmitRun = now;

    // Admission windows that ran out free their slots.
    this.sql.exec("UPDATE line SET status = 'expired' WHERE status = 'active' AND admission_expires_at <= ?", now);

    const active = this.sql.exec("SELECT COUNT(*) AS n FROM line WHERE status = 'active'").one().n as number;
    const slots = config.maxActive - active;
    if (slots > 0) {
      this.sql.exec(
        `UPDATE line SET status = 'active', admitted_at = ?, admission_expires_at = ?
         WHERE user_id IN (SELECT user_id FROM line WHERE status = 'waiting' AND ticket IS NOT NULL ORDER BY ticket LIMIT ?)`,
        now, now + config.admissionMs, slots,
      );
    }

    // Measured admission rate for the wait estimate. The very first batch (filling all
    // maxActive slots at once) isn't a steady-state rate, so it's excluded.
    let recent = this.sql.exec("SELECT COUNT(*) AS n FROM line WHERE admitted_at > ?", now - RATE_WINDOW_MS).one()
      .n as number;
    if (now - config.onSaleAt < RATE_WINDOW_MS) recent = Math.max(0, recent - config.maxActive);
    const windowSec = Math.min(RATE_WINDOW_MS, Math.max(1000, now - config.onSaleAt)) / 1000;
    this.recentAdmissionsPerSec = recent / windowSec;
  }

  private takeTicket(): number {
    const next = Number(this.readMeta("nextTicket") ?? 1);
    this.writeMeta("nextTicket", next + 1);
    return next;
  }

  private mustConfig(): QueueConfig {
    if (!this.config) throw new Error("Queue not configured — reset the event from /admin");
    return this.config;
  }

  private readConfig(): QueueConfig | null {
    const raw = this.readMeta("config");
    return raw ? JSON.parse(raw) : null;
  }

  private readMeta(key: string): string | undefined {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? (row.value as string) : undefined;
  }

  private writeMeta(key: string, value: string | number): void {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
  }
}
