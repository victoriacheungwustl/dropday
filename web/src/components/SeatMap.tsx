import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { SeatView, SectionInfo } from "../../../worker/src/shared/types";
import { money } from "../lib/format";

const PITCH = 24; // distance between seat centers
const R = 8.5; // seat radius
const VIEW_W = 560;
const SECTION_GAP = 56;
const TOP = 96; // room for the stage

interface Props {
  sections: SectionInfo[];
  seats: Record<string, SeatView>;
  pending: Set<string>;
  now: number;
  onSeatClick: (seat: SeatView) => void;
}

interface Layout {
  height: number;
  sections: { section: SectionInfo; x: number; y: number; width: number; height: number }[];
  /** Rows in visual order (front to back), for arrow-key navigation. */
  rowOrder: { sectionId: string; row: string; seatsPerRow: number }[];
}

export type DisplayStatus = "open" | "mine" | "held" | "sold" | "pending";

export function displayStatus(seat: SeatView, pending: Set<string>, now: number): DisplayStatus {
  if (pending.has(seat.id)) return "pending";
  // Mirror the server rule: a hold past its expiry is open, even before the server's broadcast arrives.
  if (seat.status === "held" && seat.mine && seat.expiresAt !== null && seat.expiresAt <= now) return "open";
  if (seat.status === "held") return seat.mine ? "mine" : "held";
  return seat.status;
}

const STATUS_TEXT: Record<DisplayStatus, string> = {
  open: "Available",
  mine: "Held by you",
  held: "Held by someone else",
  sold: "Sold",
  pending: "Holding…",
};

export function SeatMap({ sections, seats, pending, now, onSeatClick }: Props) {
  const [zoom, setZoom] = useState(1);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [inspectId, setInspectId] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const layout = useMemo<Layout>(() => {
    let y = TOP;
    const placed: Layout["sections"] = [];
    const rowOrder: Layout["rowOrder"] = [];
    for (const section of sections) {
      const width = section.seatsPerRow * PITCH;
      const height = section.rows.length * PITCH;
      placed.push({ section, x: (VIEW_W - width) / 2, y: y + 22, width, height });
      for (const row of section.rows) rowOrder.push({ sectionId: section.id, row, seatsPerRow: section.seatsPerRow });
      y += height + 22 + SECTION_GAP;
    }
    return { height: y - SECTION_GAP + 24, sections: placed, rowOrder };
  }, [sections]);

  const sectionById = useMemo(() => new Map(sections.map((s) => [s.id, s])), [sections]);
  const firstSeatId = sections[0] ? `${sections[0].id}-${sections[0].rows[0]}-1` : null;
  const tabStop = focusedId ?? firstSeatId;
  const inspected = inspectId ? seats[inspectId] : null;

  function focusSeat(id: string) {
    setFocusedId(id);
    setInspectId(id);
    svgRef.current?.querySelector<SVGGElement>(`[data-seat="${id}"]`)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    const current = focusedId ?? firstSeatId;
    if (!current) return;
    const [sectionId, row, numText] = current.split("-");
    const number = Number(numText);
    const rowIndex = layout.rowOrder.findIndex((r) => r.sectionId === sectionId && r.row === row);
    const here = layout.rowOrder[rowIndex];
    let target: string | null = null;

    switch (event.key) {
      case "ArrowLeft":
        target = `${sectionId}-${row}-${Math.max(1, number - 1)}`;
        break;
      case "ArrowRight":
        target = `${sectionId}-${row}-${Math.min(here.seatsPerRow, number + 1)}`;
        break;
      case "ArrowUp":
      case "ArrowDown": {
        const next = layout.rowOrder[rowIndex + (event.key === "ArrowUp" ? -1 : 1)];
        if (next) target = `${next.sectionId}-${next.row}-${Math.min(next.seatsPerRow, number)}`;
        break;
      }
      case "Enter":
      case " ": {
        const seat = seats[current];
        if (seat) onSeatClick(seat);
        event.preventDefault();
        return;
      }
      default:
        return;
    }
    event.preventDefault();
    if (target) focusSeat(target);
  }

  return (
    <div className="seatmap">
      <div className="seatmap-toolbar">
        <div className="seat-inspector" aria-live="polite">
          {inspected ? (
            <>
              <strong>{sectionById.get(inspected.sectionId)?.name}</strong> · Row {inspected.row} · Seat {inspected.number} ·{" "}
              {money(inspected.priceCents)} · <span>{STATUS_TEXT[displayStatus(inspected, pending, now)]}</span>
            </>
          ) : (
            <span className="muted-on-dark">Hover or tab to a seat for details. Arrow keys move, Enter holds.</span>
          )}
        </div>
        <div className="zoom" role="group" aria-label="Zoom">
          <button type="button" onClick={() => setZoom((z) => Math.max(1, z - 0.5))} disabled={zoom <= 1} aria-label="Zoom out">
            −
          </button>
          <button type="button" onClick={() => setZoom((z) => Math.min(3, z + 0.5))} disabled={zoom >= 3} aria-label="Zoom in">
            +
          </button>
        </div>
      </div>

      <div className="seatmap-scroll">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEW_W} ${layout.height}`}
          style={{ width: `${zoom * 100}%`, minWidth: zoom > 1 ? undefined : 320 }}
          role="grid"
          aria-label="Seat map. Use arrow keys to move between seats and Enter to hold or release."
          onKeyDown={onKeyDown}
        >
          <defs>
            <pattern id="hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" fill="#1d2750" />
              <line x1="0" y1="0" x2="0" y2="4" stroke="#a9b2d6" strokeWidth="1.6" />
            </pattern>
          </defs>

          <g aria-hidden="true">
            <rect x={VIEW_W / 2 - 150} y={20} width={300} height={44} rx={22} className="stage" />
            <text x={VIEW_W / 2} y={48} textAnchor="middle" className="stage-label">
              STAGE
            </text>
          </g>

          {layout.sections.map(({ section, x, y }) => (
            <g key={section.id}>
              <text x={VIEW_W / 2} y={y - 12} textAnchor="middle" className="section-label" aria-hidden="true">
                {section.name.toUpperCase()} · {money(section.priceCents)}
              </text>
              {section.rows.map((row, rowIdx) => (
                <g key={row} role="row">
                  <text x={x - 14} y={y + rowIdx * PITCH + PITCH / 2 + 4} textAnchor="middle" className="row-label" aria-hidden="true">
                    {row}
                  </text>
                  {Array.from({ length: section.seatsPerRow }, (_, i) => {
                    const id = `${section.id}-${row}-${i + 1}`;
                    const seat = seats[id];
                    if (!seat) return null;
                    const status = displayStatus(seat, pending, now);
                    const cx = x + i * PITCH + PITCH / 2;
                    const cy = y + rowIdx * PITCH + PITCH / 2;
                    const actionable = status === "open" || status === "mine";
                    return (
                      <g
                        key={id}
                        data-seat={id}
                        role="gridcell"
                        tabIndex={id === tabStop ? 0 : -1}
                        aria-label={`${section.name}, row ${row}, seat ${i + 1}, ${money(section.priceCents)}, ${STATUS_TEXT[status]}`}
                        aria-disabled={!actionable}
                        aria-selected={status === "mine"}
                        className={`seat seat-${status}`}
                        onClick={() => {
                          setFocusedId(id);
                          onSeatClick(seat);
                        }}
                        onMouseEnter={() => setInspectId(id)}
                        onFocus={() => {
                          setFocusedId(id);
                          setInspectId(id);
                        }}
                      >
                        <SeatGlyph status={status} cx={cx} cy={cy} />
                      </g>
                    );
                  })}
                </g>
              ))}
            </g>
          ))}
        </svg>
      </div>
      <Legend />
    </div>
  );
}

/** Each status has a distinct *shape* as well as color, so the map works without color vision. */
export function SeatGlyph({ status, cx, cy, r = R }: { status: DisplayStatus; cx: number; cy: number; r?: number }) {
  switch (status) {
    case "open":
      return <circle cx={cx} cy={cy} r={r} className="glyph-open" />;
    case "mine":
      return (
        <g>
          <circle cx={cx} cy={cy} r={r + 1} className="glyph-mine" />
          <path d={`M${cx - r * 0.45} ${cy} l${r * 0.32} ${r * 0.35} l${r * 0.6} -${r * 0.7}`} className="glyph-check" />
        </g>
      );
    case "held":
      return <circle cx={cx} cy={cy} r={r - 0.5} className="glyph-held" />;
    case "sold": {
      const d = r * 0.42;
      return (
        <g>
          <circle cx={cx} cy={cy} r={r - 1.5} className="glyph-sold" />
          <path d={`M${cx - d} ${cy - d} L${cx + d} ${cy + d} M${cx + d} ${cy - d} L${cx - d} ${cy + d}`} className="glyph-x" />
        </g>
      );
    }
    case "pending":
      return <circle cx={cx} cy={cy} r={r} className="glyph-pending" />;
  }
}

function Legend() {
  const items: { status: DisplayStatus; label: string }[] = [
    { status: "open", label: "Available" },
    { status: "mine", label: "Yours" },
    { status: "held", label: "Held by someone" },
    { status: "sold", label: "Sold" },
  ];
  return (
    <ul className="legend" aria-label="Seat legend">
      {items.map((item) => (
        <li key={item.status}>
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
            <SeatGlyph status={item.status} cx={11} cy={11} />
          </svg>
          {item.label}
        </li>
      ))}
    </ul>
  );
}
