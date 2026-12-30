import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverWorkspace } from '../src/index.ts';

function writeTree(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('Discovery: Multi-repo scan detects TS + Python stacks, Pre-Flight leaks, and Doc-Code Drift', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-disc-'));
  const billingDir = path.join(root, 'billing-api');
  const authDir = path.join(root, 'auth-api');

  try {
    writeTree(billingDir, {
      'package.json': JSON.stringify({
        name: 'billing-api',
        dependencies: { express: '^4.19.0', pg: '^8.12.0' },
        devDependencies: { vitest: '^2.0.0' },
      }),
      '.env': 'STRIPE_API_URL=https://api.stripe.com/v1\nDATABASE_URL=postgres://localhost/billing\n',
      '.github/workflows/ci.yml': 'name: CI\non: [push]\n',
      'docs/billing-spec.md': [
        '# Billing Spec',
        '- BR-14: `POST /api/billing/subscribe` updates `subscriptions` and sets `grace_until`.',
        '- Legacy endpoint: `DELETE /api/billing/legacy-cancel` in `src/legacy/cancel.ts`.',
        '- Package index note: `pypi.org` should never be flagged as a code symbol.',
      ].join('\n'),
      'migrations/001_init.sql': 'CREATE TABLE subscriptions (id SERIAL PRIMARY KEY, user_id INT, status TEXT);',
      'src/routes.ts': [
        'import express from "express";',
        'const app = express();',
        'app.post("/api/billing/subscribe", async (req, res) => {',
        '  await fetch("https://api.stripe.com/v1/charges");',
        '  // INSERT INTO subscriptions VALUES (1, "active")',
        '  res.json({ ok: true });',
        '});',
      ].join('\n'),
      'tests/billing.test.ts': 'test("basic", () => { expect(1).toBe(1); });',
    });

    writeTree(authDir, {
      'pyproject.toml': '[project]\ndependencies = ["fastapi", "sqlalchemy", "pytest"]\n',
      'app/login.py': [
        'from fastapi import APIRouter',
        'router = APIRouter()',
        '@router.post("/api/auth/login")',
        'def login(user_id: int):',
        '    query = "SELECT status FROM subscriptions WHERE user_id = :id"',
        '    return {"ok": True}',
      ].join('\n'),
      'tests/test_login.py': 'def test_smoke(): assert True\n',
    });

    const report = discoverWorkspace([billingDir, authDir]);

    assert.equal(report.repos.length, 2);
    const billing = report.repos.find((r) => r.name === 'billing-api')!;
    const auth = report.repos.find((r) => r.name === 'auth-api')!;

    assert.ok(billing.languages.includes('typescript'));
    assert.ok(billing.frameworks.includes('express'));
    assert.ok(billing.test_runners.includes('vitest'));
    assert.ok(billing.ci_files.includes('.github/workflows/ci.yml'));

    assert.ok(auth.languages.includes('python'));
    assert.ok(auth.frameworks.includes('fastapi'));
    assert.ok(auth.test_runners.includes('pytest'));
    assert.ok(auth.db_orms.includes('sqlalchemy'));

    // Pre-Flight catches live Stripe URL + unisolated outbound fetch
    assert.equal(report.preflight.requires_gate2_confirmation, true);
    assert.ok(report.preflight.layer1_live_url_warnings.some((w) => w.url_host === 'api.stripe.com'));
    assert.ok(report.preflight.potential_unisolated_leaks.some((l) => l.boundary_kind === 'http_outbound'));

    // Drift ignores domain names like pypi.org while catching real broken endpoint/file/field refs
    assert.ok(report.drift.spec_status === 'DRIFT_WARNING' || report.drift.spec_status === 'HIGH_DRIFT');
    assert.ok(report.drift.drift_ratio_pct > 0);
    assert.ok(report.drift.broken_references.some((b) => b.reference.includes('/api/billing/legacy-cancel')));
    assert.ok(report.drift.broken_references.some((b) => b.reference === 'src/legacy/cancel.ts'));
    assert.ok(report.drift.broken_references.some((b) => b.reference === 'grace_until'));
    assert.ok(!report.drift.broken_references.some((b) => b.reference === 'pypi.org'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Discovery: Missing specs returns MISSING_SPECS for GATE-3 prompt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-nospec-'));
  try {
    writeTree(root, {
      'src/index.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });
    const report = discoverWorkspace([root]);
    assert.equal(report.drift.spec_status, 'MISSING_SPECS');
    assert.match(report.drift.gate3_recommendation, /GATE-3/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
