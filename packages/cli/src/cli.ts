#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { RoomStore, renderOracleStampBanner } from '../../core/src/index.ts';
import { detectInstalledProviders } from '../../providers/src/index.ts';
import { createDashboardServer, runWorkspaceScanIntoStore } from './server.ts';

function printHelp(): void {
  console.log(
    [
      'DidYouTestThis (dytt) — Local-First Spec-First Test Denetim & A/B Benchmark Platformu',
      '',
      'Kullanım:',
      '  dytt scan <repo1> [repo2...] [--session <dir>] [--json]',
      '      Bağlı repoları salt-okunur tarar (Stack, Pre-Flight, Doc-Code Drift, 4 Katmanlı Grafik).',
      '  dytt ui [repo1] [repo2...] [--port 4317] [--session <dir>]',
      '      Yerel Web UI panelini (http://127.0.0.1:<port>) başlatır.',
      '  dytt providers',
      '      Yerel makinede kurulu AI CLI sağlayıcılarını ve Docker durumunu denetler.',
    ].join('\n')
  );
}

function parseFlags(args: string[]): {
  positionals: string[];
  sessionDir: string;
  port: number;
  json: boolean;
} {
  const positionals: string[] = [];
  let sessionDir = path.resolve(process.cwd(), '.dytt/sessions/default');
  let port = 4317;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--session' && args[i + 1]) {
      sessionDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--port' && args[i + 1]) {
      port = Number(args[i + 1]) || 4317;
      i += 1;
    } else if (args[i] === '--json') {
      json = true;
    } else if (!args[i].startsWith('-')) {
      positionals.push(args[i]);
    }
  }
  return { positionals, sessionDir, port, json };
}

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return 0;
  }

  if (cmd === 'providers') {
    const probes = await detectInstalledProviders();
    for (const p of probes) {
      console.log(`${p.name.padEnd(10)} : ${p.installed ? `KURULU (${p.version})` : 'YOK'}`);
    }
    return 0;
  }

  if (cmd === 'scan') {
    const { positionals, sessionDir, json } = parseFlags(rest);
    const targets = positionals.length > 0 ? positionals : [process.cwd()];
    fs.mkdirSync(sessionDir, { recursive: true });
    const dbPath = path.join(sessionDir, 'room.db');
    const store = new RoomStore(dbPath);
    try {
      const { discovery, graph } = runWorkspaceScanIntoStore(store, targets);
      if (json) {
        console.log(JSON.stringify({ session_dir: sessionDir, oracle_stamp: store.getOracleStamp(), discovery, graph }, null, 2));
      } else {
        console.log(renderOracleStampBanner(store.getOracleStamp()));
        console.log(`\nTaranan Repo Sayısı      : ${discovery.repos.length}`);
        console.log(`Pre-Flight Sızıntı Riski : ${discovery.preflight.potential_unisolated_leaks.length} (GATE-2 gerekli: ${discovery.preflight.requires_gate2_confirmation ? 'EVET' : 'Hayır'})`);
        console.log(`Doc-Code Drift           : ${discovery.drift.spec_status} (%${discovery.drift.drift_ratio_pct}, ${discovery.drift.broken_references.length} kırık referans)`);
        console.log(`4 Katmanlı Grafik        : ${graph.summary.node_count} düğüm, ${graph.summary.edge_count} kenar`);
        console.log(`Çapraz Sınır Boşlukları  : ${graph.cross_boundary_gaps.length}`);
        for (const g of graph.cross_boundary_gaps) {
          console.log(`  - [${g.gap_id} ${g.severity.toUpperCase()}] ${g.boundary_node}: ${g.writer_service} -> ${g.reader_service}`);
        }
        console.log(`\nOturum DB: ${dbPath}`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (cmd === 'ui') {
    const { positionals, sessionDir, port } = parseFlags(rest);
    const dbPath = path.join(sessionDir, 'room.db');
    const handle = await createDashboardServer({
      dbPath,
      port,
      initialRepoPaths: positionals,
    });
    console.log(`DidYouTestThis Yerel Panel yayında: ${handle.url}`);
    console.log(`Oturum veritabanı: ${dbPath}`);
    console.log('Kapatmak için Ctrl+C basın.');
    await new Promise<void>((resolve) => {
      process.once('SIGINT', async () => {
        await handle.close();
        resolve();
      });
      process.once('SIGTERM', async () => {
        await handle.close();
        resolve();
      });
    });
    return 0;
  }

  console.error(`Bilinmeyen komut: ${cmd}`);
  printHelp();
  return 1;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('src', 'cli.ts'));
if (isDirect) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
