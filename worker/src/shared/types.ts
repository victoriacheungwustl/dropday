// Types shared by the Worker and the React app (the wire contract).

export type SeatStatus = "open" | "held" | "sold";

export interface SectionInfo {
  id: string;
  name: string;
  priceCents: number;
  rows: string[];
  seatsPerRow: number;
}

/** What a client sees for one seat. `mine` / `expiresAt` are only set for the viewer's own holds. */
export interface SeatView {
  id: string;
  sectionId: string;
  row: string;
  number: number;
  priceCents: number;
  status: SeatStatus;
  mine: boolean;
  expiresAt: number | null;
}

export interface SeatChange {
  id: string;
  status: SeatStatus;
  mine: boolean;
  expiresAt: number | null;
}

/** WebSocket messages from server to client. */
export type ServerMessage =
  | { type: "snapshot"; version: number; serverNow: number; holdMs: number; sections: SectionInfo[]; seats: SeatView[] }
  | { type: "diff"; version: number; serverNow: number; changes: SeatChange[] };

export interface OrderSummary {
  orderId: string;
  eventId: string;
  seatIds: string[];
  totalCents: number;
  createdAt: number;
}

export type QueueStatus =
  | { state: "not_in_line"; serverNow: number; onSaleAt: number }
  | { state: "before_sale"; serverNow: number; onSaleAt: number }
  | { state: "waiting"; serverNow: number; onSaleAt: number; position: number; estimatedWaitSec: number }
  | { state: "admitted"; serverNow: number; onSaleAt: number; token: string; admissionExpiresAt: number }
  | { state: "done"; serverNow: number; onSaleAt: number }
  | { state: "expired"; serverNow: number; onSaleAt: number };

export interface EventInfo {
  id: string;
  name: string;
  venue: string;
  startsAt: number;
  onSaleAt: number;
  demoMode: boolean;
  maxActive: number;
}

export interface ApiError {
  ok: false;
  code: string;
  message: string;
  suggestions?: string[];
}
