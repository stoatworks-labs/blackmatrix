import { useEffect, useMemo, useRef, useState } from 'react';
import { DevicesPage } from './components/DevicesPage';
import { SourcesPage } from './components/SourcesPage';
import { Matrix } from './components/Matrix';
import { PatchView } from './components/PatchView';
import { SalvoPanel, type BuilderEntry } from './components/SalvoPanel';
import { FailoverPanel } from './components/FailoverPanel';
import { RouteThroughPanel } from './components/RouteThroughPanel';
import { WiringPage } from './components/WiringPage';
import { useFleet } from './useFleet';
import { useIsMobile } from './useIsMobile';
import { MobileRouter } from './components/MobileRouter';
import { useTakeState, type Crosspoint, type UndoEntry } from './takeState';
import { claimedReason } from './claims';
import { useSimulatorFleet } from './simulator/useSimulatorFleet';
import { PROBLEM_LABELS, type Destination } from './types';

/**
 * Chosen at build time, so the simulator build contains no client for a server
 * it will never have, and the real build contains no simulator. Constant across
 * every render, which is what makes picking a hook like this legitimate.
 */
const SIMULATOR = import.meta.env.VITE_SIMULATOR === '1';
const useFleetImpl = SIMULATOR ? useSimulatorFleet : useFleet;
const LAYOUT_KEY = 'blackmatrix.layout.v1';

export function App() {
  const api = useFleetImpl();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<'matrix' | 'devices' | 'sources' | 'wiring'>('matrix');
  const [flashNotice, setFlashNotice] = useState<string | null>(null);
  const [building, setBuilding] = useState(false);
  /** Grid or patch bay: two drawings of the same crosspoints, so the choice is only the operator's taste. Kept per browser. */
  const [layout, setLayout] = useState<'grid' | 'patch'>(() => {
    try {
      return window.localStorage.getItem(LAYOUT_KEY) === 'patch' ? 'patch' : 'grid';
    } catch {
      return 'grid';
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_KEY, layout);
    } catch {
      /* private browsing — the choice just will not persist */
    }
  }, [layout]);
  const [builder, setBuilder] = useState<BuilderEntry[]>([]);

  const devices = api.snapshot?.devices ?? [];
  const links = api.snapshot?.links ?? [];
  const device = devices.find((candidate) => candidate.id === selectedId) ?? devices[0] ?? null;

  // The support footer appends itself to <body>, which for a full-viewport
  // control surface means the page grows past 100vh and scrolling it drags the
  // top bar off screen. It belongs on a page that scrolls anyway.
  //
  // The node is held rather than re-found each time: moving it into a page's
  // slot makes it a child of that page, so React removes it from the document
  // when that page unmounts, and a fresh querySelector then finds nothing.
  const footerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    const place = (): void => {
      if (cancelled) return;
      footerRef.current ??= document.querySelector<HTMLElement>('.sw-support');
      const footer = footerRef.current;
      if (!footer) {
        // The script is deferred and may not have run yet.
        window.setTimeout(place, 120);
        return;
      }
      const slot = document.getElementById('support-slot');
      const home = slot ?? document.body;
      if (footer.parentElement !== home) home.appendChild(footer);
    };
    place();
    return () => {
      cancelled = true;
    };
  }, [view]);

  const isMobile = useIsMobile();
  const take = useTakeState(api.snapshot);

  // Preset is the default on a phone, once. A mis-tap on a touch screen in live
  // mode is a crosspoint on air; staging makes a wrong tap cost nothing. Set
  // once rather than on every resize, so choosing Live is not undone underneath
  // the operator.
  const presetDefaulted = useRef(false);
  useEffect(() => {
    if (isMobile && !presetDefaulted.current) {
      presetDefaulted.current = true;
      take.setMode('preset');
    }
  }, [isMobile, take]);

  /** Say something for a few seconds and then stop saying it. */
  const flash = (message: string): void => {
    setFlashNotice(message);
    window.setTimeout(() => setFlashNotice(null), 6000);
  };

  /**
   * A crosspoint click. In live mode it goes now; in preset mode it joins the
   * take. Either way what it replaced is recorded, so undo has somewhere to
   * put things back to.
   */
  const onRoute = (destination: string, source: number): void => {
    if (!device) return;
    // Before staging as well as before routing: a take of a claimed crosspoint
    // is refused at the server, and finding that out at the take — with the
    // rest of the take already gone through — is the worst moment to find it.
    const refusal = claimedReason(device, destination, api.address);
    if (refusal) {
      flash(refusal);
      return;
    }
    if (take.mode === 'preset') {
      take.stage(device.id, destination, source);
      return;
    }
    const from = take.liveSource(device.id, destination);
    void api.route(device.id, destination, source);
    take.remember([{ deviceId: device.id, destination, source, from }]);
  };

  const onTake = async (): Promise<void> => {
    const entries = take.stagedList;
    if (entries.length === 0) return;
    const undo: UndoEntry[] = entries.map((entry) => ({
      ...entry,
      from: take.liveSource(entry.deviceId, entry.destination),
    }));
    await api.take(entries);
    take.remember(undo);
    take.clear();
  };

  /**
   * A route through the wiring. Sent at once rather than staged — the panel's
   * own plan is the preset — and remembered for undo downstream first, the
   * reverse of how it went up, so an undo moves the switcher off the cable
   * before the router changes what the cable carries.
   */
  const onRouteThrough = async (steps: Crosspoint[]): Promise<void> => {
    const undo: UndoEntry[] = steps
      .map((step) => ({ ...step, from: take.liveSource(step.deviceId, step.destination) }))
      .filter((entry) => entry.from !== entry.source);
    await api.routeThrough(steps);
    if (undo.length > 0) take.remember([...undo].reverse());
  };

  /**
   * Undo puts back what the last change replaced — but only where that change
   * is still the thing on air. If a destination has moved since, by another
   * operator or a panel, undoing would be overwriting a decision nobody asked
   * about, so those are skipped and named.
   */
  const onUndo = async (): Promise<void> => {
    const batch = take.popUndo();
    if (!batch) return;
    const nameOf = (deviceId: string, destinationId: string): string => {
      const target = devices.find((candidate) => candidate.id === deviceId);
      const destination = target?.matrix?.destinations.find((candidate) => candidate.id === destinationId);
      return destination?.label ?? destinationId;
    };

    const stale: string[] = [];
    const restore = batch.filter((entry) => {
      if (take.liveSource(entry.deviceId, entry.destination) === entry.source) return true;
      stale.push(nameOf(entry.deviceId, entry.destination));
      return false;
    });
    if (restore.length > 0) {
      await api.take(restore.map((entry) => ({ ...entry, source: entry.from })));
    }
    if (stale.length > 0) flash(`Left alone, changed since: ${stale.join(', ')}`);
  };

  const salvoMembers = useMemo(
    () => new Set(builder.map((entry) => `${entry.deviceId}:${entry.destination}`)),
    [builder],
  );

  const addToSalvo = (destination: Destination): void => {
    if (!device?.matrix) return;
    const source = device.matrix.routes[destination.id] ?? -1;
    if (source < 0) return;
    const key = `${device.id}:${destination.id}`;
    setBuilder((current) =>
      current.some((entry) => `${entry.deviceId}:${entry.destination}` === key)
        ? current.filter((entry) => `${entry.deviceId}:${entry.destination}` !== key)
        : [...current, { deviceId: device.id, destination: destination.id, source, label: destination.label }],
    );
  };

  return (
    <div className="app">
      {SIMULATOR ? (
        <div className="demo-banner">
          <strong>Demo.</strong> Every device here is simulated in this browser tab. Nothing is on a network, nothing
          is being controlled, and no switcher or router can be reached from a web page —{' '}
          <span className="demo-why">
            the ATEM protocol is UDP and the Videohub protocol is raw TCP, neither of which a browser can open
          </span>
          . To route real hardware, run the app on the show network. The{' '}
          <a href="https://stoatworks-labs.com/software/blackmatrix/">project page</a> has the downloads and the
          user guide.
        </div>
      ) : null}

      <header className="topbar">
        <div className="brand">
          <h1>BlackMatrix{SIMULATOR ? ' — Demo' : ''}</h1>
          <span className={`link${api.connected ? ' up' : ''}`}>
            {SIMULATOR ? 'simulated' : api.connected ? 'live' : 'reconnecting…'}
          </span>
        </div>
        <nav className="devices">
          {devices.map((candidate) => (
            <button
              type="button"
              key={candidate.id}
              className={`device${candidate.id === device?.id ? ' active' : ''} ${candidate.connection}`}
              onClick={() => setSelectedId(candidate.id)}
              title={`${candidate.model} at ${candidate.address}${candidate.problem ? ` — ${candidate.problem.message}` : ''}`}
            >
              <strong>{candidate.name}</strong>
              <span>
                {candidate.connection}
                {candidate.problem && candidate.connection !== 'connected' ? ` · ${PROBLEM_LABELS[candidate.problem.kind]}` : ''}
                {candidate.videohubPort ? ` · videohub :${candidate.videohubPort}` : ''}
                {candidate.videohubClients > 0 ? ` · ${candidate.videohubClients} panel` : ''}
              </span>
            </button>
          ))}
          {devices.length === 0 ? <span className="none">No devices yet</span> : null}
        </nav>
        {view === 'matrix' && !isMobile ? (
          <div className="mode-switch layout-switch" role="group" aria-label="Routing layout">
            <button
              type="button"
              className={layout === 'grid' ? 'on' : ''}
              onClick={() => setLayout('grid')}
              title="Crosspoint grid: sources across the top, destinations down the side"
            >
              Grid
            </button>
            <button
              type="button"
              className={layout === 'patch' ? 'on' : ''}
              onClick={() => setLayout('patch')}
              title="Patch bay: sources and destinations in two columns, drag a wire between them"
            >
              Patch
            </button>
          </div>
        ) : null}
        {view === 'matrix' && !isMobile ? (
          <div className={`take-bar ${take.mode}`}>
            <div className="mode-switch" role="group" aria-label="Routing mode">
              <button
                type="button"
                className={take.mode === 'live' ? 'on live' : ''}
                onClick={() => take.setMode('live')}
                title="Every crosspoint happens the moment you click it"
              >
                Live
              </button>
              <button
                type="button"
                className={take.mode === 'preset' ? 'on preset' : ''}
                onClick={() => take.setMode('preset')}
                title="Stage crosspoints and apply them together on Take"
              >
                Preset
              </button>
            </div>
            <button
              type="button"
              className="take-button"
              disabled={take.stagedList.length === 0}
              onClick={() => void onTake()}
              title="Apply every staged crosspoint at once"
            >
              Take{take.stagedList.length > 0 ? ` ${take.stagedList.length}` : ''}
            </button>
            <button
              type="button"
              disabled={take.stagedList.length === 0}
              onClick={take.clear}
              title="Discard everything staged"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={take.undoDepth === 0}
              onClick={() => void onUndo()}
              title="Put back what the last change replaced"
            >
              Undo{take.undoDepth > 0 ? ` ${take.undoDepth}` : ''}
            </button>
          </div>
        ) : null}

        <div className="view-tabs">
          <button
            type="button"
            className={`view-toggle${view === 'matrix' ? ' on' : ''}`}
            onClick={() => setView('matrix')}
          >
            Routing
          </button>
          <button
            type="button"
            className={`view-toggle${view === 'sources' ? ' on' : ''}`}
            onClick={() => setView('sources')}
            title="Which connector feeds each input channel"
          >
            Source routing
          </button>
          <button
            type="button"
            className={`view-toggle${view === 'wiring' ? ' on' : ''}`}
            onClick={() => setView('wiring')}
            title="Which output is cabled into which input, between devices"
          >
            Wiring
          </button>
          <button
            type="button"
            className={`view-toggle${view === 'devices' ? ' on' : ''}`}
            onClick={() => setView('devices')}
            title="Add, edit and remove devices"
          >
            Devices
          </button>
        </div>
      </header>

      {api.error ? <div className="error">{api.error}</div> : null}
      {flashNotice ? (
        <div className="notice" onClick={() => setFlashNotice(null)} role="status">
          {flashNotice}
        </div>
      ) : null}
      {api.notice ? (
        <div className="notice" onClick={api.clearNotice} role="status">
          {api.notice}
        </div>
      ) : null}

      <main>
        {view === 'matrix' && isMobile ? (
          <MobileRouter
            devices={devices}
            device={device}
            onSelectDevice={setSelectedId}
            mode={take.mode}
            onSetMode={take.setMode}
            staged={take.staged}
            stagedCount={take.stagedList.length}
            undoDepth={take.undoDepth}
            onRoute={onRoute}
            onUnstage={(destination) => device && take.unstage(device.id, destination)}
            onTake={() => void onTake()}
            onClear={take.clear}
            onUndo={() => void onUndo()}
            self={api.address}
            links={links}
            onRouteThrough={onRouteThrough}
            onOpenWiring={() => setView('wiring')}
          />
        ) : view === 'sources' ? (
          <SourcesPage
            device={device}
            onSetPort={async (input, port) => {
              if (device) await api.setInputPort(device.id, input, port);
            }}
            onRename={async (input, label) => {
              if (device) await api.setSourceLabel(device.id, input, label);
            }}
          />
        ) : view === 'wiring' ? (
          <WiringPage devices={devices} links={links} onEdit={api.editLinks} />
        ) : view === 'devices' ? (
          <DevicesPage
            devices={devices}
            onAdd={api.addDevice}
            onUpdate={api.updateDevice}
            onRemove={api.removeDevice}
            onReconnect={api.reconnectDevice}
            onDiscover={api.discover}
            onAddFromCatalogue={api.addFromCatalogue}
          />
        ) : device && layout === 'patch' ? (
          <PatchView
            device={device}
            devices={devices}
            links={links}
            mode={take.mode}
            staged={take.staged}
            onRoute={onRoute}
            onUnstage={(destination) => take.unstage(device.id, destination)}
            self={api.address}
          />
        ) : device ? (
          <Matrix
            device={device}
            devices={devices}
            links={links}
            salvoMembers={salvoMembers}
            mode={take.mode}
            staged={take.staged}
            onRoute={onRoute}
            onUnstage={(destination) => take.unstage(device.id, destination)}
            onClaim={(destination, action) => void api.lock(device.id, destination, action)}
            self={api.address}
            onRename={(destination, label) => void api.labelDestination(device.id, destination, label)}
            onAddToSalvo={building ? addToSalvo : null}
          />
        ) : (
          <div className="empty">
            <h2>Nothing to route yet</h2>
            <p>
              Open <button type="button" className="linkish" onClick={() => setView('devices')}>Devices</button>{' '}
              {SIMULATOR
                ? 'and add a virtual switcher or router from the model list.'
                : 'to scan the network or add one by address.'}
            </p>
          </div>
        )}

        {view === 'matrix' && !isMobile ? (
          <aside className="salvos">
          <RouteThroughPanel
            devices={devices}
            links={links}
            onRouteThrough={onRouteThrough}
            onOpenWiring={() => setView('wiring')}
          />
          <SalvoPanel
          salvos={api.snapshot?.salvos ?? []}
          devices={devices}
          building={building}
          builder={builder}
          onToggleBuilding={() => setBuilding((current) => !current)}
          onRemove={(index) => setBuilder((current) => current.filter((_, i) => i !== index))}
          onSave={(name) => {
            void api.saveSalvo({
              name,
              crosspoints: builder.map(({ deviceId, destination, source }) => ({
                deviceId,
                destination,
                source,
              })),
            });
            setBuilder([]);
            setBuilding(false);
          }}
          onTake={(id) => void api.takeSalvo(id)}
            onDelete={(id) => void api.deleteSalvo(id)}
          />
          <FailoverPanel
            watches={api.snapshot?.failover ?? []}
            salvos={api.snapshot?.salvos ?? []}
            onSave={(watch) => void api.saveWatch(watch)}
            onDelete={(id) => void api.deleteWatch(id)}
            onArm={(id, armed) => void api.armWatch(id, armed)}
            onTrigger={(id) => void api.triggerWatch(id)}
            onRestore={(id) => void api.restoreWatch(id)}
          />
          </aside>
        ) : null}
      </main>
    </div>
  );
}
