import type { InventoryDO } from "./inventory-do";
import type { QueueDO } from "./queue-do";

export interface Env {
  INVENTORY: DurableObjectNamespace<InventoryDO>;
  QUEUE: DurableObjectNamespace<QueueDO>;
  DB: D1Database;
  ADMISSION_SECRET: string;
  /** Shared password for /api/admin/*. If unset, the admin API is locked (never open by default). */
  ADMIN_PASSWORD?: string;
}

export function requireSecret(env: Env): string {
  if (!env.ADMISSION_SECRET) {
    throw new Error("ADMISSION_SECRET is not set. Copy .dev.vars.example to .dev.vars (local) or run `wrangler secret put ADMISSION_SECRET`.");
  }
  return env.ADMISSION_SECRET;
}
