import { describe, expect, it, vi } from 'vitest';
import { startWorkerServices, type WorkerServices } from './worker-services.js';
import type { AppContext } from './poller.js';

function makeCtx(role?: AppContext['role']): AppContext {
  return {
    config: { mock: false },
    influx: { enabled: false }, // ensureInfluxDatabases sauté (hors périmètre du test)
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    role,
  } as unknown as AppContext;
}

function makeServices() {
  return { poller: { start: vi.fn() }, consolidator: { start: vi.fn() }, archiver: { start: vi.fn() } };
}

describe('startWorkerServices (K2 — S1.3)', () => {
  it('rôle absent ⇒ comportement actuel : poller + consolidateur + archiver démarrés', () => {
    const services = makeServices();
    startWorkerServices(makeCtx(undefined), services as unknown as WorkerServices);
    expect(services.poller.start).toHaveBeenCalledTimes(1);
    expect(services.consolidator.start).toHaveBeenCalledTimes(1);
    expect(services.archiver.start).toHaveBeenCalledTimes(1);
  });

  it("rôle 'all' ⇒ idem", () => {
    const services = makeServices();
    startWorkerServices(makeCtx('all'), services as unknown as WorkerServices);
    expect(services.poller.start).toHaveBeenCalledTimes(1);
  });

  it("rôle 'edge' ⇒ AUCUN service de fond démarré (garde-fou Lot 1 k8s)", () => {
    const services = makeServices();
    startWorkerServices(makeCtx('edge'), services as unknown as WorkerServices);
    expect(services.poller.start).not.toHaveBeenCalled();
    expect(services.consolidator.start).not.toHaveBeenCalled();
    expect(services.archiver.start).not.toHaveBeenCalled();
  });

  it("rôle 'worker' ⇒ services de fond démarrés", () => {
    const services = makeServices();
    startWorkerServices(makeCtx('worker'), services as unknown as WorkerServices);
    expect(services.poller.start).toHaveBeenCalledTimes(1);
  });
});
