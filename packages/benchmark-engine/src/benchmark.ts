import { renderOracleStampBanner } from '../../core/src/index.ts';
import type { BugShowcaseEntry, OracleStamp, RoomStore } from '../../core/src/index.ts';
import { discoverRepo, isTestFile, runPreFlightScan, walkFiles } from '../../discovery/src/index.ts';
import { buildSystemGraph } from '../../graph-engine/src/index.ts';
import {
  assertProdCodeUnchanged,
  runTestCommandInSandbox,
} from '../../sandbox-runner/src/index.ts';
import type { IsolationMode, ProdHashManifest } from '../../sandbox-runner/src/index.ts';
import { classifyCandidateSpecTest } from './classifier.ts';
import type { CandidateSpecTest, NewTestClassification } from './classifier.ts';
import { runTargetedMutationCheck } from './mutation.ts';
import type { MutationReport } from './mutation.ts';
import { analyzeTestHealth } from './smells.ts';
import type { TestHealthReport } from './smells.ts';

export interface ArmBenchmarkMetrics {
  arm: 'A_BASELINE' | 'B_CANDIDATE';
  prod_hash_verified: boolean;
  prod_sha256: string;
  // Dimension 1: Fault Detection Power
  mutation: MutationReport;
  // Dimension 2: Spec & Cross-Boundary Coverage
  spec_rules_total: number;
  spec_rules_covered: number;
  spec_coverage_pct: number;
  cross_boundary_gaps_remaining: number;
  // Dimension 3: Speed & Efficiency
  median_duration_ms: number;
  run_durations_ms: number[];
  mutants_killed_per_minute: number;
  // Dimension 4: Reliability / Flakiness & Order-Dependency
  repeat_runs: number;
  pass_runs: number;
  flaky_detected: boolean;
  flakiness_rate_pct: number;
  order_dependent_detected: boolean;
  // Dimension 5: Test Code Health
  health: TestHealthReport;
  // Dimension 6: Infrastructure & Isolation
  isolation_mode: IsolationMode;
  egress_blocked_signals: string[];
  db_isolation_tools: string[];
}

export interface ABBenchmarkScorecard {
  generated_at: string;
  oracle_stamp: OracleStamp;
  arm_a: ArmBenchmarkMetrics;
  arm_b: ArmBenchmarkMetrics;
  deltas: {
    mutation_score_delta_pct: number;
    spec_coverage_delta_pct: number;
    duration_delta_ms: number;
    smells_delta: number;
    efficiency_delta_mutants_per_min: number;
  };
  candidate_classifications: NewTestClassification[];
  verified_bugs: BugShowcaseEntry[];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function measureSingleArm(params: {
  arm: 'A_BASELINE' | 'B_CANDIDATE';
  armDir: string;
  expectedProdManifest: ProdHashManifest;
  command: string;
  args: string[];
  buildReversedArgs?: (testFilesReversed: string[]) => string[];
  repeatRuns: number;
  maxMutants: number;
  isolationMode: IsolationMode;
  peerRepoDirs?: string[];
}): Promise<ArmBenchmarkMetrics> {
  // Verify prod code untouched BEFORE running
  const preManifest = assertProdCodeUnchanged(params.expectedProdManifest, params.armDir);

  const durations: number[] = [];
  let passRuns = 0;
  const egressSignals = new Set<string>();

  for (let i = 0; i < params.repeatRuns; i += 1) {
    const res = await runTestCommandInSandbox({
      cwd: params.armDir,
      command: params.command,
      args: params.args,
      isolationMode: params.isolationMode,
      timeoutMs: 60_000,
    });
    durations.push(res.duration_ms);
    if (res.exit_code === 0) passRuns += 1;
    for (const s of res.egress_blocked_signals) egressSignals.add(s);
  }

  // Order-dependency check (reversed test file order — idflakies principle)
  let orderDependentDetected = false;
  const testFiles = walkFiles(params.armDir).filter((f) => isTestFile(f));
  if (params.buildReversedArgs && testFiles.length >= 2 && passRuns === params.repeatRuns) {
    const reversedArgs = params.buildReversedArgs([...testFiles].reverse());
    const revRes = await runTestCommandInSandbox({
      cwd: params.armDir,
      command: params.command,
      args: reversedArgs,
      isolationMode: params.isolationMode,
      timeoutMs: 60_000,
    });
    if (revRes.exit_code !== 0) {
      orderDependentDetected = true;
    }
  }

  const flakyDetected = passRuns > 0 && passRuns < params.repeatRuns;
  const flakinessRatePct =
    params.repeatRuns > 0 && flakyDetected
      ? Math.round((Math.min(passRuns, params.repeatRuns - passRuns) / params.repeatRuns) * 1000) / 10
      : 0;

  // Dimension 1: Targeted Mutation Testing
  const mutation = await runTargetedMutationCheck({
    armDir: params.armDir,
    command: params.command,
    args: params.args,
    isolationMode: params.isolationMode,
    maxMutants: params.maxMutants,
  });

  // Dimension 2: 4-Layer Graph (Spec coverage + Cross-boundary gaps)
  const armRepo = discoverRepo(params.armDir);
  const peerRepos = (params.peerRepoDirs ?? []).map((p) => discoverRepo(p));
  const allRepos = [armRepo, ...peerRepos];
  const graph = buildSystemGraph(allRepos);
  const preflight = runPreFlightScan(allRepos);

  const specNodes = graph.nodes.filter((n) => n.kind === 'spec_rule');
  const coveredSpecIds = new Set(
    graph.edges.filter((e) => e.kind === 'TESTS_TARGET' && e.to.startsWith('spec:')).map((e) => e.to)
  );
  const specCoveredCount = specNodes.filter((n) => coveredSpecIds.has(n.id)).length;
  const specCoveragePct =
    specNodes.length > 0 ? Math.round((specCoveredCount / specNodes.length) * 1000) / 10 : 0;

  // Dimension 5: Test Code Health
  const health = analyzeTestHealth(params.armDir);

  // Verify prod code STILL untouched AFTER all runs
  assertProdCodeUnchanged(params.expectedProdManifest, params.armDir);

  const medMs = median(durations);
  const mutantsPerMin =
    medMs > 0 ? Math.round((mutation.mutants_killed / (medMs / 60_000)) * 10) / 10 : 0;

  return {
    arm: params.arm,
    prod_hash_verified: true,
    prod_sha256: preManifest.combined_sha256,
    mutation,
    spec_rules_total: specNodes.length,
    spec_rules_covered: specCoveredCount,
    spec_coverage_pct: specCoveragePct,
    cross_boundary_gaps_remaining: graph.cross_boundary_gaps.length,
    median_duration_ms: medMs,
    run_durations_ms: durations,
    mutants_killed_per_minute: mutantsPerMin,
    repeat_runs: params.repeatRuns,
    pass_runs: passRuns,
    flaky_detected: flakyDetected,
    flakiness_rate_pct: flakinessRatePct,
    order_dependent_detected: orderDependentDetected,
    health,
    isolation_mode: params.isolationMode,
    egress_blocked_signals: [...egressSignals],
    db_isolation_tools: preflight.layer2_test_isolation_tools,
  };
}

/**
 * Deterministic 6-Dimensional A vs B Benchmark Engine (0 LLM).
 * Runs Arm A (original) and Arm B (new/optimized) sequentially under equal isolated conditions,
 * classifies candidate spec tests into Accepted vs Confirmed App Bugs, and persists to RoomStore.
 */
export async function runABBenchmark(params: {
  armADir: string;
  armBDir: string;
  expectedProdManifest: ProdHashManifest;
  command: string;
  armAArgs: string[];
  armBArgs: string[];
  buildReversedArgs?: (testFilesReversed: string[]) => string[];
  candidateSpecTests?: CandidateSpecTest[];
  peerRepoDirs?: string[];
  repeatRuns?: number;
  maxMutants?: number;
  isolationMode?: IsolationMode;
  store?: RoomStore;
  oracleStamp?: OracleStamp;
}): Promise<ABBenchmarkScorecard> {
  const repeatRuns = params.repeatRuns ?? 3;
  const maxMutants = params.maxMutants ?? 12;
  const isolationMode: IsolationMode = params.isolationMode ?? 'local-sandbox';

  const armA = await measureSingleArm({
    arm: 'A_BASELINE',
    armDir: params.armADir,
    expectedProdManifest: params.expectedProdManifest,
    command: params.command,
    args: params.armAArgs,
    buildReversedArgs: params.buildReversedArgs,
    repeatRuns,
    maxMutants,
    isolationMode,
    peerRepoDirs: params.peerRepoDirs,
  });

  const armB = await measureSingleArm({
    arm: 'B_CANDIDATE',
    armDir: params.armBDir,
    expectedProdManifest: params.expectedProdManifest,
    command: params.command,
    args: params.armBArgs,
    buildReversedArgs: params.buildReversedArgs,
    repeatRuns,
    maxMutants,
    isolationMode,
    peerRepoDirs: params.peerRepoDirs,
  });

  const classifications: NewTestClassification[] = [];
  for (const cand of params.candidateSpecTests ?? []) {
    const cls = await classifyCandidateSpecTest({
      armBDir: params.armBDir,
      candidate: cand,
      store: params.store,
      repeatRuns,
      isolationMode,
    });
    classifications.push(cls);
  }

  const verifiedBugs: BugShowcaseEntry[] = params.store
    ? params.store.listVerifiedBugs()
    : classifications.filter((c) => c.bug_entry).map((c) => c.bug_entry!);

  const oracleStamp: OracleStamp = params.oracleStamp ??
    params.store?.getOracleStamp() ?? {
      oracle_mode: 'SPEC_ONLY',
      warning: 'Specler ve dokümanlar üzerinden gidilmiştir; kod iş mantığı oracle olarak incelenmemiştir.',
      spec_sources: [],
      drift_summary: 'Belirtilmedi',
      approved_at: null,
      gate_id: 'GATE-3',
    };

  const scorecard: ABBenchmarkScorecard = {
    generated_at: new Date().toISOString(),
    oracle_stamp: oracleStamp,
    arm_a: armA,
    arm_b: armB,
    deltas: {
      mutation_score_delta_pct:
        Math.round((armB.mutation.mutation_score_pct - armA.mutation.mutation_score_pct) * 10) / 10,
      spec_coverage_delta_pct:
        Math.round((armB.spec_coverage_pct - armA.spec_coverage_pct) * 10) / 10,
      duration_delta_ms: armB.median_duration_ms - armA.median_duration_ms,
      smells_delta: armB.health.total_smells - armA.health.total_smells,
      efficiency_delta_mutants_per_min:
        Math.round((armB.mutants_killed_per_minute - armA.mutants_killed_per_minute) * 10) / 10,
    },
    candidate_classifications: classifications,
    verified_bugs: verifiedBugs,
  };

  if (params.store) {
    params.store.writeArtifact({
      key: 'benchmark:latest',
      kind: 'benchmark_metrics',
      authorRole: 'engine',
      content: scorecard,
    });
  }

  return scorecard;
}

export function renderScorecardMarkdown(card: ABBenchmarkScorecard): string {
  const lines: string[] = [
    '# DidYouTestThis — 6 Boyutlu A/B Benchmark Karnesi',
    '',
    '```text',
    renderOracleStampBanner(card.oracle_stamp),
    '```',
    '',
    '| Boyut | Metrik | A Kolu (Orijinal) | B Kolu (Yeni/Optimize) | Fark |',
    '|---|---|---:|---:|---:|',
    `| 1. Hata Yakalama | Mutation Score | %${card.arm_a.mutation.mutation_score_pct} (${card.arm_a.mutation.mutants_killed}/${card.arm_a.mutation.mutants_total}) | %${card.arm_b.mutation.mutation_score_pct} (${card.arm_b.mutation.mutants_killed}/${card.arm_b.mutation.mutants_total}) | ${card.deltas.mutation_score_delta_pct >= 0 ? '+' : ''}%${card.deltas.mutation_score_delta_pct} |`,
    `| 2. Spec & Sınır | Spec Kapsamı | %${card.arm_a.spec_coverage_pct} (${card.arm_a.spec_rules_covered}/${card.arm_a.spec_rules_total}) | %${card.arm_b.spec_coverage_pct} (${card.arm_b.spec_rules_covered}/${card.arm_b.spec_rules_total}) | ${card.deltas.spec_coverage_delta_pct >= 0 ? '+' : ''}%${card.deltas.spec_coverage_delta_pct} |`,
    `| 2. Spec & Sınır | Kalan Çapraz Sınır Boşluğu | ${card.arm_a.cross_boundary_gaps_remaining} | ${card.arm_b.cross_boundary_gaps_remaining} | ${card.arm_b.cross_boundary_gaps_remaining - card.arm_a.cross_boundary_gaps_remaining} |`,
    `| 3. Hız & Verim | Medyan Süre | ${card.arm_a.median_duration_ms} ms | ${card.arm_b.median_duration_ms} ms | ${card.deltas.duration_delta_ms >= 0 ? '+' : ''}${card.deltas.duration_delta_ms} ms |`,
    `| 3. Hız & Verim | Öldürülen Mutant / Dk | ${card.arm_a.mutants_killed_per_minute} | ${card.arm_b.mutants_killed_per_minute} | ${card.deltas.efficiency_delta_mutants_per_min >= 0 ? '+' : ''}${card.deltas.efficiency_delta_mutants_per_min} |`,
    `| 4. Kararlılık | Flaky / Sıra Bağımlılığı | ${card.arm_a.flaky_detected ? 'EVET' : 'Hayır'} / ${card.arm_a.order_dependent_detected ? 'EVET' : 'Hayır'} | ${card.arm_b.flaky_detected ? 'EVET' : 'Hayır'} / ${card.arm_b.order_dependent_detected ? 'EVET' : 'Hayır'} | — |`,
    `| 5. Test Sağlığı | Test Smell / Over-Mocking | ${card.arm_a.health.total_smells} / ${card.arm_a.health.over_mocking_ratio} | ${card.arm_b.health.total_smells} / ${card.arm_b.health.over_mocking_ratio} | ${card.deltas.smells_delta >= 0 ? '+' : ''}${card.deltas.smells_delta} |`,
    `| 6. İzolasyon | Prod Hash Eşitliği | ${card.arm_a.prod_hash_verified ? 'Doğrulandı' : 'HATA'} | ${card.arm_b.prod_hash_verified ? 'Doğrulandı' : 'HATA'} | Aynı Prod Kodu |`,
  ];

  lines.push('', '## Ayrı Bug & Spec İhlali Vitrini');
  if (card.verified_bugs.length === 0) {
    lines.push('- Doğrulanmış uygulama bug\'ı / spec ihlali tespit edilmedi.');
  } else {
    for (const bug of card.verified_bugs) {
      lines.push(
        `- **${bug.bug_id}** (${bug.severity.toUpperCase()} · \`${bug.spec_ref}\`): Beklenen: *${bug.expected_behavior}* | Gerçekleşen: \`${bug.actual_behavior}\` (Test: \`${bug.test_file}\`)`
      );
    }
  }

  return lines.join('\n');
}
