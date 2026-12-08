import type { SectionInfo } from "../shared/types";
import type { Seat } from "./inventory-engine";

// A fake venue: 3 sections, 468 seats. Rows are listed front-to-back, which the
// "best seats" search relies on (earlier row = closer to the stage).
export const DEFAULT_SECTIONS: SectionInfo[] = [
  { id: "FLR", name: "Floor", priceCents: 18900, rows: letters(8), seatsPerRow: 16 },
  { id: "LWR", name: "Lower Bowl", priceCents: 11900, rows: letters(10), seatsPerRow: 18 },
  { id: "UPR", name: "Upper Deck", priceCents: 6900, rows: letters(8), seatsPerRow: 20 },
];

function letters(count: number): string[] {
  return Array.from({ length: count }, (_, i) => String.fromCharCode(65 + i));
}

export function seatId(sectionId: string, row: string, number: number): string {
  return `${sectionId}-${row}-${number}`;
}

export function generateSeats(sections: SectionInfo[] = DEFAULT_SECTIONS): Seat[] {
  const seats: Seat[] = [];
  for (const section of sections) {
    for (const row of section.rows) {
      for (let n = 1; n <= section.seatsPerRow; n++) {
        seats.push({
          id: seatId(section.id, row, n),
          sectionId: section.id,
          row,
          number: n,
          priceCents: section.priceCents,
          status: "open",
          holderId: null,
          holdExpiresAt: null,
          orderId: null,
        });
      }
    }
  }
  return seats;
}
