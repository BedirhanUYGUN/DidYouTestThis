import { measureDocCodeDrift } from './drift.ts';
import { runPreFlightScan } from './preflight.ts';
import { discoverRepo } from './scanner.ts';
import type { WorkspaceDiscoveryReport } from './scanner.ts';

export * from './scanner.ts';
export * from './preflight.ts';
export * from './drift.ts';

export function discoverWorkspace(repoPaths: string[]): WorkspaceDiscoveryReport {
  const repos = repoPaths.map((p) => discoverRepo(p));
  const preflight = runPreFlightScan(repos);
  const drift = measureDocCodeDrift(repos);
  return {
    discovered_at: new Date().toISOString(),
    repos,
    preflight,
    drift,
  };
}
