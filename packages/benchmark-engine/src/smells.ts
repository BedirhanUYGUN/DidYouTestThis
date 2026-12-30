import fs from 'node:fs';
import path from 'node:path';
import { isTestFile, walkFiles } from '../../discovery/src/index.ts';

export type TestSmellKind =
  | 'SleepyTest'
  | 'ConditionalTestLogic'
  | 'IgnoredOrFocusedTest'
  | 'EmptyTestOrNoAssertion'
  | 'AssertionRoulette'
  | 'OverMocking';

export interface TestSmellFinding {
  file: string;
  line: number;
  kind: TestSmellKind;
  evidence: string;
}

export interface TestHealthReport {
  test_file_count: number;
  estimated_test_cases: number;
  total_smells: number;
  smells_per_test_file: number;
  mock_call_count: number;
  over_mocking_ratio: number;
  findings: TestSmellFinding[];
}

export function analyzeTestHealth(rootDir: string): TestHealthReport {
  const testFiles = walkFiles(rootDir).filter((f) => isTestFile(f));
  const findings: TestSmellFinding[] = [];
  let totalTestCases = 0;
  let totalMockCalls = 0;

  for (const rel of testFiles) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    } catch {
      continue;
    }

    const lines = text.split(/\r?\n/);
    let fileCases = 0;
    let fileMocks = 0;
    let fileAssertionsWithoutMessage = 0;
    let fileTotalAssertions = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('#')) continue;

      if (/\b(?:test|it)\s*\(|^\s*def\s+test_/.test(line)) {
        fileCases += 1;
      }

      // 1. SleepyTest
      if (/\b(setTimeout|waitForTimeout|time\.sleep|asyncio\.sleep)\s*\(/.test(line)) {
        findings.push({ file: rel, line: lineNo, kind: 'SleepyTest', evidence: trimmed.slice(0, 120) });
      }

      // 2. ConditionalTestLogic
      if (/^\s*(if|for|while)\s*(\(|.+:)/.test(line)) {
        findings.push({ file: rel, line: lineNo, kind: 'ConditionalTestLogic', evidence: trimmed.slice(0, 120) });
      }

      // 3. IgnoredOrFocusedTest
      if (/\b(?:test|it|describe)\.(skip|only)\s*\(|@pytest\.mark\.skip\b/.test(line)) {
        findings.push({ file: rel, line: lineNo, kind: 'IgnoredOrFocusedTest', evidence: trimmed.slice(0, 120) });
      }

      // 4. Mock calls (Spadini et al. fragility metric)
      const mockMatches = line.match(/\b(?:vi\.mock|jest\.mock|jest\.fn|vi\.fn|mock\.method|MagicMock|@patch|sinon\.stub)\b/g);
      if (mockMatches) {
        fileMocks += mockMatches.length;
      }

      // 5. Assertions & AssertionRoulette
      if (/\b(?:assert\.|expect\(|assert\s+)/.test(line)) {
        fileTotalAssertions += 1;
        // Count assertions lacking an explanatory message string
        const hasMessageArg = /,\s*['"`][^'"`]{4,}['"`]\s*\)/.test(line);
        if (!hasMessageArg) {
          fileAssertionsWithoutMessage += 1;
        }
      }
    }

    totalTestCases += Math.max(fileCases, 1);
    totalMockCalls += fileMocks;

    if (fileTotalAssertions === 0) {
      findings.push({
        file: rel,
        line: 1,
        kind: 'EmptyTestOrNoAssertion',
        evidence: 'Test dosyasında hiçbir assert/expect doğrulaması bulunamadı.',
      });
    } else if (fileAssertionsWithoutMessage >= 6) {
      findings.push({
        file: rel,
        line: 1,
        kind: 'AssertionRoulette',
        evidence: `${fileAssertionsWithoutMessage} adet açıklamasız assertion bulundu.`,
      });
    }

    const fileMockRatio = fileMocks / Math.max(fileCases, 1);
    if (fileMockRatio >= 3) {
      findings.push({
        file: rel,
        line: 1,
        kind: 'OverMocking',
        evidence: `Test başına ortalama ${fileMockRatio.toFixed(1)} mock çağrısı (${fileMocks} mock / ${Math.max(fileCases, 1)} test).`,
      });
    }
  }

  const testFileCount = testFiles.length;
  const smellsPerFile = testFileCount > 0 ? Math.round((findings.length / testFileCount) * 100) / 100 : 0;
  const overMockingRatio =
    totalTestCases > 0 ? Math.round((totalMockCalls / totalTestCases) * 100) / 100 : 0;

  return {
    test_file_count: testFileCount,
    estimated_test_cases: totalTestCases,
    total_smells: findings.length,
    smells_per_test_file: smellsPerFile,
    mock_call_count: totalMockCalls,
    over_mocking_ratio: overMockingRatio,
    findings,
  };
}
