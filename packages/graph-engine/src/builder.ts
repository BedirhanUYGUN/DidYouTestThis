import fs from 'node:fs';
import path from 'node:path';
import type { RepoDiscovery } from '../../discovery/src/index.ts';

export type GraphLayer = 'code' | 'contract' | 'data' | 'spec';

export type GraphNodeKind =
  | 'module'
  | 'test_file'
  | 'endpoint'
  | 'event_topic'
  | 'db_table'
  | 'auth_claim'
  | 'spec_rule';

export type GraphEdgeKind =
  | 'EXPOSES_ENDPOINT'
  | 'CALLS_ENDPOINT'
  | 'EMITS_EVENT'
  | 'CONSUMES_EVENT'
  | 'WRITES_DATA'
  | 'READS_DATA'
  | 'TESTS_TARGET'
  | 'SPEC_REFERENCES';

export interface GraphNode {
  id: string;
  layer: GraphLayer;
  kind: GraphNodeKind;
  repo: string;
  label: string;
  file?: string;
  line?: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
  repo: string;
  file?: string;
  line?: number;
}

export interface CrossBoundaryGap {
  gap_id: string;
  boundary_node: string;
  boundary_kind: 'db_table' | 'event_topic' | 'endpoint' | 'auth_claim';
  severity: 'critical' | 'high';
  writer_service: string;
  writer_evidence: string;
  reader_service: string;
  reader_evidence: string;
  explanation: string;
}

export interface SystemGraph {
  built_at: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  cross_boundary_gaps: CrossBoundaryGap[];
  summary: {
    repo_count: number;
    node_count: number;
    edge_count: number;
    db_tables: number;
    event_topics: number;
    endpoints: number;
    spec_rules: number;
    test_files: number;
    cross_boundary_gap_count: number;
  };
}

const RESERVED_TABLE_WORDS = new Set([
  'const', 'let', 'var', 'function', 'class', 'return', 'import', 'export', 'from', 'join',
  'select', 'where', 'set', 'values', 'into', 'table', 'type', 'interface', 'string', 'number',
  'boolean', 'null', 'undefined', 'true', 'false', 'new', 'async', 'await', 'try', 'catch',
  'if', 'else', 'for', 'while', 'switch', 'case', 'default', 'this', 'super', 'void', 'any',
]);

function normalizeTableName(raw: string): string {
  const cleaned = raw.trim().replace(/^["'`]|["'`]$/g, '').toLowerCase();
  const parts = cleaned.split('.');
  return parts[parts.length - 1] ?? cleaned;
}

function isValidTableIdentifier(name: string): boolean {
  if (!name || name.length < 2 || name.length > 60) return false;
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return false;
  return !RESERVED_TABLE_WORDS.has(name);
}

function singularOrPluralAliases(table: string): string[] {
  const set = new Set<string>([table]);
  if (table.endsWith('s') && table.length > 3) set.add(table.slice(0, -1));
  else set.add(`${table}s`);
  return [...set];
}

export function buildSystemGraph(repos: RepoDiscovery[]): SystemGraph {
  const nodeMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();

  const addNode = (node: GraphNode) => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node);
    }
  };

  const addEdge = (edge: GraphEdge) => {
    const key = `${edge.from}|${edge.kind}|${edge.to}|${edge.file ?? ''}|${edge.line ?? 0}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      edges.push(edge);
    }
  };

  // Pass 1: Discover canonical DB tables from SQL migrations, Prisma models, and SQLAlchemy models
  const knownTables = new Set<string>();
  for (const repo of repos) {
    for (const rel of repo.source_files) {
      let text = '';
      try {
        text = fs.readFileSync(path.join(repo.root_path, rel), 'utf8');
      } catch {
        continue;
      }

      // SQL CREATE TABLE
      const sqlCreate = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/gi;
      let m: RegExpExecArray | null = sqlCreate.exec(text);
      while (m) {
        const tbl = normalizeTableName(m[1]);
        knownTables.add(tbl);
        addNode({ id: `table:${tbl}`, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl, file: `${repo.name}/${rel}` });
        m = sqlCreate.exec(text);
      }

      // Prisma model Name
      if (rel.endsWith('.prisma')) {
        const prismaModel = /^\s*model\s+([A-Za-z0-9_]+)\s*\{/gm;
        let pm: RegExpExecArray | null = prismaModel.exec(text);
        while (pm) {
          const tbl = pm[1].toLowerCase();
          knownTables.add(tbl);
          addNode({ id: `table:${tbl}`, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl, file: `${repo.name}/${rel}` });
          pm = prismaModel.exec(text);
        }
      }

      // SQLAlchemy __tablename__ = "subscriptions"
      const sqla = /__tablename__\s*=\s*['"]([A-Za-z0-9_]+)['"]/g;
      let sm: RegExpExecArray | null = sqla.exec(text);
      while (sm) {
        const tbl = normalizeTableName(sm[1]);
        knownTables.add(tbl);
        addNode({ id: `table:${tbl}`, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl, file: `${repo.name}/${rel}` });
        sm = sqla.exec(text);
      }
    }
  }

  // Pass 2: Extract Layer 1 (Code), Layer 2 (Endpoints & Events), Layer 3 (DB/Claim reads & writes)
  for (const repo of repos) {
    for (const rel of repo.source_files) {
      const modId = `module:${repo.name}/${rel}`;
      addNode({ id: modId, layer: 'code', kind: 'module', repo: repo.name, label: `${repo.name}/${rel}`, file: rel });

      let text = '';
      try {
        text = fs.readFileSync(path.join(repo.root_path, rel), 'utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const lineNo = i + 1;

        // Exposed HTTP endpoints (Express / Fastify / FastAPI / Flask)
        const routeMatch = line.match(
          /\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`\s]+)['"`]|@(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`\s]+)['"`]/i
        );
        if (routeMatch) {
          const method = (routeMatch[1] ?? routeMatch[3] ?? 'GET').toUpperCase();
          const routePath = (routeMatch[2] ?? routeMatch[4] ?? '/').toLowerCase();
          const epId = `endpoint:${method} ${routePath}`;
          addNode({ id: epId, layer: 'contract', kind: 'endpoint', repo: repo.name, label: `${method} ${routePath}`, file: `${repo.name}/${rel}`, line: lineNo });
          addEdge({ from: modId, to: epId, kind: 'EXPOSES_ENDPOINT', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
        }

        // Outbound HTTP calls referencing internal paths
        const callMatch = line.match(/(?:fetch|axios\.(?:get|post|put|delete)|requests\.(?:get|post|put|delete)|httpx\.(?:get|post))\s*\(\s*['"`][^'"`]*(\/[a-z0-9_/:{}-]+)['"`]/i);
        if (callMatch) {
          const calledPath = callMatch[1].toLowerCase();
          const methodGuess = line.match(/\.(post|put|delete|patch)\s*\(/i)?.[1]?.toUpperCase() ?? 'GET';
          const epId = `endpoint:${methodGuess} ${calledPath}`;
          addNode({ id: epId, layer: 'contract', kind: 'endpoint', repo: 'shared', label: `${methodGuess} ${calledPath}` });
          addEdge({ from: modId, to: epId, kind: 'CALLS_ENDPOINT', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
        }

        // Event emit / publish / produce
        const emitMatch = line.match(/\.(?:emit|publish|produce|sendEvent)\s*\(\s*['"`]([A-Za-z0-9_.:-]+)['"`]/);
        if (emitMatch) {
          const topic = emitMatch[1].toLowerCase();
          const topicId = `topic:${topic}`;
          addNode({ id: topicId, layer: 'contract', kind: 'event_topic', repo: 'shared', label: topic });
          addEdge({ from: modId, to: topicId, kind: 'EMITS_EVENT', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
        }

        // Event subscribe / consume / on
        const consumeMatch = line.match(/\.(?:subscribe|consume|onEvent|on)\s*\(\s*['"`]([A-Za-z0-9_.:-]+)['"`]/);
        if (consumeMatch && !/^(data|error|close|end|line|exit|listening)$/.test(consumeMatch[1])) {
          const topic = consumeMatch[1].toLowerCase();
          const topicId = `topic:${topic}`;
          addNode({ id: topicId, layer: 'contract', kind: 'event_topic', repo: 'shared', label: topic });
          addEdge({ from: modId, to: topicId, kind: 'CONSUMES_EVENT', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
        }

        // SQL & ORM DB Writes
        const sqlWrite = line.match(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z0-9_."`]+)/i);
        if (sqlWrite) {
          const tbl = normalizeTableName(sqlWrite[1]);
          if (isValidTableIdentifier(tbl)) {
            knownTables.add(tbl);
            const tblId = `table:${tbl}`;
            addNode({ id: tblId, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl });
            addEdge({ from: modId, to: tblId, kind: 'WRITES_DATA', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
          }
        }

        const ormWrite = line.match(/\b(?:prisma|db)\.([A-Za-z0-9_]+)\.(?:create|update|upsert|delete|insert)\b/i);
        if (ormWrite) {
          const tbl = normalizeTableName(ormWrite[1]);
          if (isValidTableIdentifier(tbl)) {
            knownTables.add(tbl);
            const tblId = `table:${tbl}`;
            addNode({ id: tblId, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl });
            addEdge({ from: modId, to: tblId, kind: 'WRITES_DATA', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
          }
        }

        // SQL & ORM DB Reads
        const sqlRead = line.match(/\b(?:FROM|JOIN)\s+([A-Za-z0-9_."`]+)/i);
        if (sqlRead && /\bSELECT\b/i.test(line)) {
          const tbl = normalizeTableName(sqlRead[1]);
          if (isValidTableIdentifier(tbl)) {
            knownTables.add(tbl);
            const tblId = `table:${tbl}`;
            addNode({ id: tblId, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl });
            addEdge({ from: modId, to: tblId, kind: 'READS_DATA', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
          }
        }

        const ormRead = line.match(/\b(?:prisma|db)\.([A-Za-z0-9_]+)\.(?:findUnique|findFirst|findMany|select|get)\b/i);
        if (ormRead) {
          const tbl = normalizeTableName(ormRead[1]);
          if (isValidTableIdentifier(tbl)) {
            knownTables.add(tbl);
            const tblId = `table:${tbl}`;
            addNode({ id: tblId, layer: 'data', kind: 'db_table', repo: 'shared', label: tbl });
            addEdge({ from: modId, to: tblId, kind: 'READS_DATA', repo: repo.name, file: `${repo.name}/${rel}`, line: lineNo });
          }
        }

        // Shared auth / subscription claims (e.g., jwt/user plan_tier, is_premium, subscription_status, grace_until)
        const claimMatch = line.match(/\b(is_premium|plan_tier|subscription_status|grace_until|user_role)\b/i);
        if (claimMatch) {
          const claim = claimMatch[1].toLowerCase();
          const claimId = `claim:${claim}`;
          addNode({ id: claimId, layer: 'data', kind: 'auth_claim', repo: 'shared', label: claim });
          const isAssignment = new RegExp(`\\b${claim}\\s*(?::|=)(?!=)`, 'i').test(line);
          addEdge({
            from: modId,
            to: claimId,
            kind: isAssignment ? 'WRITES_DATA' : 'READS_DATA',
            repo: repo.name,
            file: `${repo.name}/${rel}`,
            line: lineNo,
          });
        }
      }
    }

    // Pass 3: Layer 4 Spec rules (BR-*, FR-*, NFR-*, UC-*, RBAC-*, AC-*, REQ-*, GATE-*)
    for (const specRel of repo.spec_files) {
      let text = '';
      try {
        text = fs.readFileSync(path.join(repo.root_path, specRel), 'utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const m = lines[i].match(/\b((?:BR|FR|NFR|UC|RBAC|AC|REQ|GATE)-\d+(?:\.\d+)?)\b/);
        if (m) {
          const ruleId = m[1].toUpperCase();
          const nodeId = `spec:${ruleId}`;
          addNode({
            id: nodeId,
            layer: 'spec',
            kind: 'spec_rule',
            repo: repo.name,
            label: `${ruleId}: ${lines[i].replace(/^[#*\-\s]+/, '').trim().slice(0, 88)}`,
            file: `${repo.name}/${specRel}`,
            line: i + 1,
          });
          // Link spec rule to any known table or claim mentioned on the same line
          const lowerLine = lines[i].toLowerCase();
          for (const tbl of knownTables) {
            if (lowerLine.includes(tbl)) {
              addEdge({ from: nodeId, to: `table:${tbl}`, kind: 'SPEC_REFERENCES', repo: repo.name, file: `${repo.name}/${specRel}`, line: i + 1 });
            }
          }
        }
      }
    }
  }

  // Pass 4 (after all repos populated nodeMap): link test files across ALL repos to target nodes
  for (const repo of repos) {
    for (const testRel of repo.test_files) {
      const testId = `test:${repo.name}/${testRel}`;
      addNode({ id: testId, layer: 'code', kind: 'test_file', repo: repo.name, label: `${repo.name}/${testRel}`, file: testRel });

      let text = '';
      try {
        text = fs.readFileSync(path.join(repo.root_path, testRel), 'utf8');
      } catch {
        continue;
      }
      const lowerText = text.toLowerCase();

      // Link test file to endpoints, topics, tables, claims, and spec rules referenced in it
      for (const node of nodeMap.values()) {
        if (node.kind === 'db_table') {
          const aliases = singularOrPluralAliases(node.label);
          if (aliases.some((a) => lowerText.includes(a))) {
            addEdge({ from: testId, to: node.id, kind: 'TESTS_TARGET', repo: repo.name, file: `${repo.name}/${testRel}` });
          }
        } else if (node.kind === 'event_topic' || node.kind === 'auth_claim') {
          if (lowerText.includes(node.label)) {
            addEdge({ from: testId, to: node.id, kind: 'TESTS_TARGET', repo: repo.name, file: `${repo.name}/${testRel}` });
          }
        } else if (node.kind === 'endpoint') {
          const epPath = node.label.split(' ')[1] ?? '';
          if (epPath && lowerText.includes(epPath)) {
            addEdge({ from: testId, to: node.id, kind: 'TESTS_TARGET', repo: repo.name, file: `${repo.name}/${testRel}` });
          }
        } else if (node.kind === 'spec_rule') {
          const code = node.id.replace('spec:', '').toLowerCase();
          if (lowerText.includes(code)) {
            addEdge({ from: testId, to: node.id, kind: 'TESTS_TARGET', repo: repo.name, file: `${repo.name}/${testRel}` });
          }
        }
      }
    }
  }

  const nodes = [...nodeMap.values()];
  const gaps = detectCrossBoundaryGaps(nodes, edges);

  return {
    built_at: new Date().toISOString(),
    nodes,
    edges,
    cross_boundary_gaps: gaps,
    summary: {
      repo_count: repos.length,
      node_count: nodes.length,
      edge_count: edges.length,
      db_tables: nodes.filter((n) => n.kind === 'db_table').length,
      event_topics: nodes.filter((n) => n.kind === 'event_topic').length,
      endpoints: nodes.filter((n) => n.kind === 'endpoint').length,
      spec_rules: nodes.filter((n) => n.kind === 'spec_rule').length,
      test_files: nodes.filter((n) => n.kind === 'test_file').length,
      cross_boundary_gap_count: gaps.length,
    },
  };
}

/**
 * Deterministic Cross-Boundary Gap Detection:
 * Finds every shared data/event/endpoint/claim boundary where Service A writes/emits
 * and Service B reads/consumes, yet NO test verifies BOTH sides of the boundary together.
 */
export function detectCrossBoundaryGaps(nodes: GraphNode[], edges: GraphEdge[]): CrossBoundaryGap[] {
  const gaps: CrossBoundaryGap[] = [];
  const boundaryNodes = nodes.filter(
    (n) => n.kind === 'db_table' || n.kind === 'event_topic' || n.kind === 'endpoint' || n.kind === 'auth_claim'
  );

  // Build map of which repos each test file interacts with (for cross-service integration tests)
  const testTargetNodes = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.kind === 'TESTS_TARGET') {
      const set = testTargetNodes.get(e.from) ?? new Set<string>();
      set.add(e.to);
      testTargetNodes.set(e.from, set);
    }
  }

  let gapCounter = 1;

  for (const bNode of boundaryNodes) {
    const writers = edges.filter(
      (e) =>
        e.to === bNode.id &&
        (e.kind === 'WRITES_DATA' || e.kind === 'EMITS_EVENT' || e.kind === 'EXPOSES_ENDPOINT')
    );
    const readers = edges.filter(
      (e) =>
        e.to === bNode.id &&
        (e.kind === 'READS_DATA' || e.kind === 'CONSUMES_EVENT' || e.kind === 'CALLS_ENDPOINT')
    );

    if (writers.length === 0 || readers.length === 0) continue;

    // Pair distinct writer repo with distinct reader repo
    const seenPairs = new Set<string>();
    for (const w of writers) {
      for (const r of readers) {
        if (w.repo === r.repo) continue;
        const pairKey = `${w.repo}->${r.repo}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        // Check if any test file references BOTH the boundary node AND symbols/endpoints from BOTH repos
        const writerRepoEndpoints = new Set(
          edges.filter((e) => e.repo === w.repo && e.kind === 'EXPOSES_ENDPOINT').map((e) => e.to)
        );
        const readerRepoEndpoints = new Set(
          edges.filter((e) => e.repo === r.repo && e.kind === 'EXPOSES_ENDPOINT').map((e) => e.to)
        );

        let hasJointCrossBoundaryTest = false;
        for (const [testId, targets] of testTargetNodes.entries()) {
          if (!targets.has(bNode.id)) continue;
          const touchesWriter =
            testId.startsWith(`test:${w.repo}/`) || [...writerRepoEndpoints].some((ep) => targets.has(ep));
          const touchesReader =
            testId.startsWith(`test:${r.repo}/`) || [...readerRepoEndpoints].some((ep) => targets.has(ep));
          if (touchesWriter && touchesReader) {
            hasJointCrossBoundaryTest = true;
            break;
          }
        }

        if (!hasJointCrossBoundaryTest) {
          const id = `GAP-${String(gapCounter).padStart(3, '0')}`;
          gapCounter += 1;
          const kind = bNode.kind as CrossBoundaryGap['boundary_kind'];
          gaps.push({
            gap_id: id,
            boundary_node: bNode.id,
            boundary_kind: kind,
            severity: kind === 'db_table' || kind === 'auth_claim' ? 'critical' : 'high',
            writer_service: w.repo,
            writer_evidence: `${w.file ?? w.from}:${w.line ?? 0}`,
            reader_service: r.repo,
            reader_evidence: `${r.file ?? r.from}:${r.line ?? 0}`,
            explanation: `'${w.repo}' servisi '${bNode.id}' sınırına yazıyor/yayınlıyor, '${r.repo}' servisi okuyor/tüketiyor; ancak iki ucu birlikte doğrulayan bir çapraz sınır/entegrasyon testi bulunamadı.`,
          });
        }
      }
    }
  }

  return gaps;
}
