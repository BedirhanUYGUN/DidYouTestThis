import fs from 'node:fs';
import path from 'node:path';
import type { PreFlightLeakPoint, PreFlightReport, RepoDiscovery } from './scanner.ts';

const ISOLATION_PATTERNS: Array<{ tool: string; regex: RegExp }> = [
  { tool: 'msw', regex: /\bmsw\b|setupServer|onUnhandledRequest|onUnhandledFrame/ },
  { tool: 'nock', regex: /\bnock\s*\(/ },
  { tool: 'testcontainers', regex: /testcontainers|PostgreSqlContainer/i },
  { tool: 'pytest-mock', regex: /\bmocker\.|unittest\.mock|@patch\b/ },
  { tool: 'responses/respx', regex: /\b(responses|respx)\./ },
  { tool: 'sqlite-memory', regex: /:memory:/ },
];

const OUTBOUND_PATTERNS: Array<{ kind: PreFlightLeakPoint['boundary_kind']; regex: RegExp }> = [
  // Only flag external/absolute URLs or dynamic URLs, NOT same-origin relative browser calls like fetch('/api/state')
  { kind: 'http_outbound', regex: /\b(?:fetch|axios\.(?:get|post|put|delete)|requests\.(?:get|post|put|delete)|httpx\.(?:get|post|AsyncClient))\s*\(\s*(?!['"`]\/)/ },
  { kind: 'payment_or_email_sdk', regex: /\b(stripe\.\w+|nodemailer\.|sendgrid\.|twilio\(|smtplib\.)/i },
  { kind: 'message_broker', regex: /\b(new\s+Kafka\(|amqplib\.connect|new\s+Queue\(|new\s+SQSClient\()/i },
  { kind: 'database', regex: /\b(new\s+Pool\(|createConnection\(|prisma\.\w+\.|sqlalchemy\.create_engine|psycopg2?\.connect)/ },
  { kind: 'filesystem_write', regex: /\b(fs\.writeFile|writeFileSync|open\([^)]*['"]w['"])/ },
];

function safeRead(fullPath: string): string {
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch {
    return '';
  }
}

export function runPreFlightScan(repos: RepoDiscovery[]): PreFlightReport {
  const externalServices = new Set<string>();
  const liveUrlWarnings: PreFlightReport['layer1_live_url_warnings'] = [];
  const isolationTools = new Set<string>();
  const outboundBoundaries: PreFlightLeakPoint[] = [];

  for (const repo of repos) {
    // Layer 1: Manifest, .env*, CI, docker-compose
    for (const envRel of repo.env_files) {
      const text = safeRead(path.join(repo.root_path, envRel));
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
        const upperKey = key.toUpperCase();
        if (upperKey.includes('POSTGRES') || upperKey.includes('DATABASE')) externalServices.add('database');
        if (upperKey.includes('REDIS')) externalServices.add('redis');
        if (upperKey.includes('KAFKA') || upperKey.includes('RABBIT')) externalServices.add('message_broker');
        if (upperKey.includes('STRIPE')) externalServices.add('stripe');
        if (upperKey.includes('SMTP') || upperKey.includes('SENDGRID')) externalServices.add('email');
        if (upperKey.includes('AWS') || upperKey.includes('S3')) externalServices.add('aws_s3');

        const urlMatch = val.match(/^https?:\/\/([^/:?#]+)/i);
        if (urlMatch) {
          const host = urlMatch[1].toLowerCase();
          if (host !== 'localhost' && host !== '127.0.0.1' && !host.endsWith('.local') && !host.endsWith('.test')) {
            liveUrlWarnings.push({ repo: repo.name, file: envRel, key, url_host: host });
          }
        }
      }
    }

    // Layer 2: Test files & test setup isolation detection
    for (const testRel of repo.test_files) {
      const text = safeRead(path.join(repo.root_path, testRel));
      for (const p of ISOLATION_PATTERNS) {
        if (p.regex.test(text)) isolationTools.add(p.tool);
      }
    }

    // Layer 3: Application outbound I/O boundaries
    for (const srcRel of repo.source_files) {
      const text = safeRead(path.join(repo.root_path, srcRel));
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        // Ignore regex pattern declarations and comments
        if (/^\s*(\/\/|#|\/\*)/.test(line) || /\bregex\s*:\s*\//.test(line)) continue;
        for (const p of OUTBOUND_PATTERNS) {
          if (p.regex.test(line)) {
            outboundBoundaries.push({
              repo: repo.name,
              file: srcRel,
              line: i + 1,
              boundary_kind: p.kind,
              evidence: line.trim().slice(0, 140),
            });
          }
        }
      }
    }
  }

  const hasHttpIsolation =
    isolationTools.has('msw') || isolationTools.has('nock') || isolationTools.has('responses/respx');
  const hasDbIsolation = isolationTools.has('testcontainers') || isolationTools.has('sqlite-memory');

  const potentialLeaks = outboundBoundaries.filter((b) => {
    if (b.boundary_kind === 'http_outbound' && !hasHttpIsolation) return true;
    if (b.boundary_kind === 'payment_or_email_sdk' && !hasHttpIsolation) return true;
    if (b.boundary_kind === 'database' && !hasDbIsolation) return true;
    if (b.boundary_kind === 'message_broker') return true;
    return false;
  });

  return {
    layer1_external_services: [...externalServices].sort(),
    layer1_live_url_warnings: liveUrlWarnings,
    layer2_test_isolation_tools: [...isolationTools].sort(),
    layer3_outbound_boundaries: outboundBoundaries,
    potential_unisolated_leaks: potentialLeaks,
    requires_gate2_confirmation: liveUrlWarnings.length > 0 || potentialLeaks.length > 0,
  };
}
