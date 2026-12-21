import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isLegal } from '@av/atem-matrix';
import { groupSources } from '../sourceGroups';
import { useViewState } from '../useViewState';
import type { Crosspoint, RouteMode } from '../takeState';
import type { DeviceView, Destination, Link, Source } from '../types';
import { ownerName } from '../claims';
import { cabledToShort, rippleOf, type Ripple } from '../wiring';

interface PatchViewProps {
  device: DeviceView;
  devices: DeviceView[];
  links: Link[];
  mode: RouteMode;
  /** Staged crosspoints across the whole fleet, keyed `deviceId:destination`. */
  staged: Record<string, Crosspoint>;
  /** The same handler the grid uses: claims, live and preset are all decided there. */
  onRoute: (destination: string, source: number) => void;
  onUnstage: (destination: string) => void;
  self: string | null;
}

/** One end of a patch being drawn: which column it started in, and what it is. */
type Pick = { side: 'source'; id: number } | { side: 'destination'; id: string };

interface Point {
  x: number;
  y: number;
}

/**
 * The patch-bay view of a device: sources in one column, destinations in the
 * other, one wire per destination to whatever it is taking.
 *
 * It is the grid drawn differently, not a second router. A wire is a crosspoint
 * that exists; drawing one calls the grid's own `onRoute`, so live, preset,
 * claims and undo all behave exactly as a click on a cell does. A router has no
 * "unrouted" — every destination takes something — so there is no gesture for
 * pulling a wire out, only for plugging its end in somewhere else.
 *
 * Folding is shared with the grid: a folded source group or destination
 * section still has its wires, they just land on the group's header.
 */
export function PatchView({ device, devices, links, mode, staged, onRoute, onUnstage, self }: PatchViewProps) {
  const { view, toggleGroup, toggleSection } = useViewState();
  const matrix = device.matrix;
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [ports, setPorts] = useState<Map<string, Point>>(new Map());
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [pick, setPick] = useState<Pick | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [hover, setHover] = useState<Pick | null>(null);
  const dragStart = useRef<Point | null>(null);
  const dragged = useRef(false);

  const groups = useMemo(() => groupSources(matrix?.sources ?? []), [matrix]);
  const sourceById = useMemo(() => {
    const map = new Map<number, Source>();
    for (const source of matrix?.sources ?? []) map.set(source.id, source);
    return map;
  }, [matrix]);
  const destinationById = useMemo(() => {
    const map = new Map<string, Destination>();
    for (const destination of matrix?.destinations ?? []) map.set(destination.id, destination);
    return map;
  }, [matrix]);

  /** Which group a source sits in, so a folded one can stand in for it. */
  const groupOf = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of groups) for (const source of entry.sources) map.set(source.id, entry.group.id);
    return map;
  }, [groups]);

  const ripples = useMemo(() => {
    const map = new Map<number, Ripple>();
    if (links.length === 0) return map;
    for (const source of matrix?.sources ?? []) {
      const ripple = rippleOf(devices, links, device.id, source.id);
      if (ripple) map.set(source.id, ripple);
    }
    return map;
  }, [devices, links, device.id, matrix]);

  const sections = useMemo(
    () =>
      (matrix?.sections ?? [])
        .map((section) => ({
          section,
          destinations: (matrix?.destinations ?? []).filter((destination) => destination.section === section.id),
        }))
        .filter((entry) => entry.destinations.length > 0),
    [matrix],
  );

  /** Where a source's wires start: its own port, or its folded group's header. */
  const sourcePortKey = useCallback(
    (id: number): string | null => {
      const group = groupOf.get(id);
      if (!group) return null;
      return view.openGroups[group] ? `src:${id}` : `grp:${group}`;
    },
    [groupOf, view.openGroups],
  );

  const destinationPortKey = useCallback(
    (destination: Destination): string =>
      view.closedSections.includes(destination.section) ? `sec:${destination.section}` : `dst:${destination.id}`,
    [view.closedSections],
  );

  /**
   * Port positions are read off the DOM after layout rather than computed, so
   * the wires follow whatever the CSS does — fonts, folding, a narrow window.
   * Positions are relative to the canvas, which scrolls with its content, so
   * scrolling never needs a re-measure; resizing does.
   */
  const measure = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const origin = canvas.getBoundingClientRect();
    const next = new Map<string, Point>();
    canvas.querySelectorAll<HTMLElement>('[data-port]').forEach((element) => {
      const rect = element.getBoundingClientRect();
      next.set(element.dataset.port!, {
        x: rect.left + rect.width / 2 - origin.left,
        y: rect.top + rect.height / 2 - origin.top,
      });
    });
    setPorts(next);
    setWidth(canvas.scrollWidth);
    setHeight(canvas.scrollHeight);
  }, []);

  useLayoutEffect(measure, [measure, matrix, view, staged, device.locks, ripples]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [measure]);

  // Escape lets go of a wire half drawn; so does switching device.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPick(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => setPick(null), [device.id]);

  if (!matrix) {
    return (
      <div className="empty">
        <h2>
          {device.name} is {device.connection}
        </h2>
        <p>No matrix until the switcher answers. Its address is {device.address}.</p>
        {device.problem ? <p className="problem">{device.problem.message}</p> : null}
      </div>
    );
  }

  const claimed = (destinationId: string): boolean => Boolean(device.locks[destinationId]);

  /** Whether the end being drawn could be plugged into this node. */
  const accepts = (target: Pick): boolean | null => {
    if (!pick || pick.side === target.side) return null;
    const sourceId = pick.side === 'source' ? pick.id : (target.id as number);
    const destinationId = pick.side === 'destination' ? pick.id : (target.id as string);
    const source = sourceById.get(sourceId);
    const destination = destinationById.get(destinationId);
    if (!source || !destination) return false;
    return isLegal(source, destination) && !claimed(destinationId);
  };

  const connect = (a: Pick, b: Pick): void => {
    const source = a.side === 'source' ? a.id : (b.id as number);
    const destination = a.side === 'destination' ? a.id : (b.id as string);
    // An illegal pair is never sent; a claimed one is, so the shared handler
    // says who holds it rather than the drop silently doing nothing.
    const s = sourceById.get(source);
    const d = destinationById.get(destination);
    if (!s || !d || !isLegal(s, d)) return;
    onRoute(destination, source);
  };

  const local = (event: { clientX: number; clientY: number }): Point => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  /** The node under a point, read from the DOM, since a drag ends on whatever it is over. */
  const nodeAt = (clientX: number, clientY: number): Pick | null => {
    const element = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-node]');
    if (!element) return null;
    const [side, id] = element.dataset.node!.split('|') as ['source' | 'destination', string];
    return side === 'source' ? { side, id: Number(id) } : { side, id };
  };

  const onNodeDown = (node: Pick, event: React.PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    // A second click on the far column completes a click-click patch.
    if (pick && pick.side !== node.side) {
      connect(pick, node);
      setPick(null);
      return;
    }
    setPick(node);
    setCursor(local(event));
    dragStart.current = { x: event.clientX, y: event.clientY };
    dragged.current = false;
  };

  const onPointerMove = (event: React.PointerEvent): void => {
    if (!pick) return;
    setCursor(local(event));
    const start = dragStart.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) dragged.current = true;
  };

  const onPointerUp = (event: React.PointerEvent): void => {
    const start = dragStart.current;
    dragStart.current = null;
    if (!pick || !start) return;
    if (!dragged.current) return; // a click: the end stays picked up until the next click
    const target = nodeAt(event.clientX, event.clientY);
    if (target && target.side !== pick.side) connect(pick, target);
    setPick(null);
  };

  // ---- wires ----

  interface Wire {
    key: string;
    from: Point;
    to: Point;
    destination: Destination;
    source: number;
    kind: 'live' | 'staged' | 'superseded';
    folded: boolean;
  }

  const wires: Wire[] = [];
  for (const destination of matrix.destinations) {
    const to = ports.get(destinationPortKey(destination));
    if (!to) continue;
    const live = matrix.routes[destination.id] ?? -1;
    const next = staged[`${device.id}:${destination.id}`]?.source ?? null;
    const folded = view.closedSections.includes(destination.section);
    if (live >= 0) {
      const key = sourcePortKey(live);
      const from = key ? ports.get(key) : undefined;
      if (from) {
        wires.push({
          key: `l:${destination.id}`,
          from,
          to,
          destination,
          source: live,
          kind: next !== null ? 'superseded' : 'live',
          folded: folded || key!.startsWith('grp:'),
        });
      }
    }
    if (next !== null) {
      const key = sourcePortKey(next);
      const from = key ? ports.get(key) : undefined;
      if (from) {
        wires.push({
          key: `s:${destination.id}`,
          from,
          to,
          destination,
          source: next,
          kind: 'staged',
          folded: folded || key!.startsWith('grp:'),
        });
      }
    }
  }

  const touches = (wire: Wire, node: Pick | null): boolean =>
    node !== null && (node.side === 'source' ? wire.source === node.id : wire.destination.id === node.id);

  const focus = hover ?? pick;
  const pickPoint = pick
    ? ports.get(pick.side === 'source' ? sourcePortKey(pick.id) ?? '' : destinationPortKey(destinationById.get(pick.id)!))
    : undefined;

  const nodeClass = (node: Pick, base: string): string => {
    const classes = [base];
    const fit = accepts(node);
    if (fit === true) classes.push('can-drop');
    if (fit === false) classes.push('cannot-drop');
    if (pick && pick.side === node.side && pick.id === node.id) classes.push('picked');
    if (focus && wires.some((wire) => wire.kind !== 'superseded' && touches(wire, focus) && touches(wire, node)))
      classes.push('linked');
    return classes.join(' ');
  };

  return (
    <div
      className={`patch-scroll mode-${mode}${pick ? ' drawing' : ''}`}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => setHover(null)}
    >
      <div className="patch" ref={canvasRef}>
        <svg className="patch-wires" width={width} height={height} aria-hidden="true">
          {wires.map((wire) => {
            const lit = touches(wire, focus);
            const dim = focus !== null && !lit;
            return (
              <path
                key={wire.key}
                d={curve(wire.from, wire.to)}
                className={[
                  'wire',
                  wire.kind,
                  `kind-${wire.destination.kind}`,
                  wire.folded ? 'folded' : '',
                  lit ? 'lit' : '',
                  dim ? 'dim' : '',
                ].join(' ')}
              />
            );
          })}
          {pick && pickPoint && cursor ? (
            <path
              className="wire drawing"
              d={pick.side === 'source' ? curve(pickPoint, cursor) : curve(cursor, pickPoint)}
            />
          ) : null}
        </svg>

        <div className="patch-col patch-sources">
          <div className="patch-colhead">Sources</div>
          {groups.map((entry) => {
            const open = view.openGroups[entry.group.id];
            return (
              <div key={entry.group.id} className="patch-group">
                <button
                  type="button"
                  className={`patch-grouphead${open ? '' : ' folded'}`}
                  onClick={() => toggleGroup(entry.group.id)}
                  title={open ? `Fold ${entry.group.label} away` : `Unfold ${entry.group.label}`}
                >
                  <span className="chev">{open ? '▾' : '▸'}</span>
                  <span>{entry.group.label}</span>
                  <span className="section-count">{entry.sources.length}</span>
                  {open ? null : <span className="patch-port" data-port={`grp:${entry.group.id}`} />}
                </button>
                {open
                  ? entry.sources.map((source) => {
                      const node: Pick = { side: 'source', id: source.id };
                      const ripple = ripples.get(source.id);
                      return (
                        <div
                          key={source.id}
                          className={nodeClass(node, `patch-node source kind-${source.kind}`)}
                          data-node={`source|${source.id}`}
                          onPointerDown={(event) => onNodeDown(node, event)}
                          onPointerEnter={() => setHover(node)}
                          onPointerLeave={() => setHover(null)}
                          title={sourceTitle(source, ripple)}
                        >
                          <span className="patch-label">
                            {source.label}
                            {ripple ? (
                              <span className="ripple"> · {ripple.broken ? '?' : ripple.origin}</span>
                            ) : null}
                          </span>
                          <span className="patch-port" data-port={`src:${source.id}`} />
                        </div>
                      );
                    })
                  : null}
              </div>
            );
          })}
        </div>

        <div className="patch-gutter" />

        <div className="patch-col patch-destinations">
          <div className="patch-colhead">Destinations</div>
          {sections.map(({ section, destinations }) => {
            const closed = view.closedSections.includes(section.id);
            const claimedHere = destinations.filter((destination) => device.locks[destination.id]).length;
            return (
              <div key={section.id} className="patch-group">
                <button
                  type="button"
                  className={`patch-grouphead${closed ? ' folded' : ''}`}
                  onClick={() => toggleSection(section.id)}
                  title={section.hint}
                >
                  {closed ? <span className="patch-port" data-port={`sec:${section.id}`} /> : null}
                  <span className="chev">{closed ? '▸' : '▾'}</span>
                  <span>{section.label}</span>
                  <span className="section-count">{destinations.length}</span>
                  {claimedHere > 0 ? <span className="section-claimed">{claimedHere} claimed</span> : null}
                </button>
                {closed
                  ? null
                  : destinations.map((destination) => {
                      const node: Pick = { side: 'destination', id: destination.id };
                      const routed = sourceById.get(matrix.routes[destination.id] ?? -1);
                      const stagedId = staged[`${device.id}:${destination.id}`]?.source ?? null;
                      const owner = device.locks[destination.id] ?? null;
                      const cable = cabledToShort(devices, links, device.id, destination.id);
                      return (
                        <div
                          key={destination.id}
                          className={nodeClass(
                            node,
                            `patch-node destination kind-${destination.kind}${owner ? ' claimed' : ''}${
                              stagedId !== null ? ' has-staged' : ''
                            }`,
                          )}
                          data-node={`destination|${destination.id}`}
                          onPointerDown={(event) => onNodeDown(node, event)}
                          onPointerEnter={() => setHover(node)}
                          onPointerLeave={() => setHover(null)}
                          title={
                            owner
                              ? `${destination.label} is claimed by ${ownerName(owner, self)} — release it to route`
                              : `${destination.label}${destination.caveat ? `\n${destination.caveat}` : ''}`
                          }
                        >
                          <span className="patch-port" data-port={`dst:${destination.id}`} />
                          <span className="patch-label">
                            {destination.label}
                            {cable.length > 0 ? <span className="cable-mark"> ⇢ {cable.join(', ')}</span> : null}
                          </span>
                          {stagedId !== null ? (
                            <button
                              type="button"
                              className="patch-current staged"
                              title="Staged. Click to drop it from the take."
                              onPointerDown={(event) => event.stopPropagation()}
                              onClick={() => onUnstage(destination.id)}
                            >
                              → {sourceById.get(stagedId)?.label ?? stagedId}
                            </button>
                          ) : (
                            <span className="patch-current">{routed?.label ?? '—'}</span>
                          )}
                          {owner ? <span className="patch-claim">🚩</span> : null}
                        </div>
                      );
                    })}
              </div>
            );
          })}
        </div>
      </div>
      <div className="patch-help">
        {pick
          ? `Drop on a ${pick.side === 'source' ? 'destination' : 'source'} to patch it · Esc to let go`
          : `Drag from a source to a destination, or the other way, to patch it${
              mode === 'preset' ? ' — staged for the next Take' : ''
            }. Click one then the other works too.`}
      </div>
    </div>
  );
}

/** A cable's sag: leave each port horizontally, so wires read as leaving one column for the other. */
function curve(from: Point, to: Point): string {
  const dx = Math.max(40, Math.abs(to.x - from.x) / 2);
  return `M${from.x},${from.y} C${from.x + dx},${from.y} ${to.x - dx},${to.y} ${to.x},${to.y}`;
}

function sourceTitle(source: Source, ripple: Ripple | undefined): string {
  const base = `${source.label} (source ${source.id})`;
  if (!ripple) return base;
  const carrying = ripple.broken ? `unknown — ${ripple.broken}` : ripple.originFull;
  return `${base}\nCabled from ${ripple.via}\nCarrying ${carrying}`;
}
