import type { ApiError } from "../../../worker/src/shared/types";

/**
 * No real auth: an anonymous id is created on first visit and kept in localStorage.
 * It identifies the user to the queue and inventory. A real system would use accounts.
 */
export function getUserId(): string {
  const KEY = "dropday.userId";
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = `u-${crypto.randomUUID()}`;
    localStorage.setItem(KEY, id);
  }
  return id;
}

/**
 * Server clock offset. Countdowns use server time, so a laptop with a wrong clock
 * still shows the true time left on a hold.
 */
let serverOffsetMs = 0;
export function noteServerTime(serverNow: number | undefined) {
  if (typeof serverNow === "number") serverOffsetMs = serverNow - Date.now();
}
export function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly suggestions?: string[],
  ) {
    super(message);
  }
}

export async function api<T>(
  method: string,
  path: string,
  opts: { body?: unknown; token?: string | null } = {},
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": getUserId(),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(path.startsWith("/admin") ? { "X-Admin-Password": adminPassword.get() } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiRequestError(0, "NETWORK", "We couldn't reach the server. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => ({}))) as T & Partial<ApiError> & { serverNow?: number };
  noteServerTime(data.serverNow);
  if (!res.ok || data.ok === false) {
    throw new ApiRequestError(res.status, data.code ?? "UNKNOWN", data.message ?? "Something went wrong.", data.suggestions);
  }
  return data;
}

/** The admin password lives only for this tab session, never in localStorage. */
export const adminPassword = {
  get(): string {
    return sessionStorage.getItem("dropday.adminPassword") ?? "";
  },
  set(value: string | null) {
    if (value) sessionStorage.setItem("dropday.adminPassword", value);
    else sessionStorage.removeItem("dropday.adminPassword");
  },
};
