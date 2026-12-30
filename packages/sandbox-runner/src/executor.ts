import { spawn } from 'node:child_process';
import path from 'node:path';

export type IsolationMode = 'local-sandbox' | 'docker-network-none';

export interface SandboxExecRequest {
  cwd: string;
  command: string;
  args: string[];
  isolationMode?: IsolationMode;
  dockerImage?: string;
  timeoutMs?: number;
  envOverrides?: Record<string, string>;
}

export interface SandboxExecResult {
  isolation_mode: IsolationMode;
  command_display: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  egress_blocked_signals: string[];
}

const SENSITIVE_ENV_KEY = /(SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL|AWS_|OPENAI_|ANTHROPIC_|STRIPE_|DATABASE_URL|^NODE_TEST_|^NODE_CHANNEL_)/i;

function buildSanitizedEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY.test(k)) continue;
    clean[k] = v;
  }
  clean.DYTT_SANDBOX = '1';
  clean.DYTT_EGRESS_BLOCKED = '1';
  // Neutralize outbound proxy variables so test code cannot accidentally call external hosts
  clean.HTTP_PROXY = 'http://127.0.0.1:9';
  clean.HTTPS_PROXY = 'http://127.0.0.1:9';
  clean.NO_PROXY = 'localhost,127.0.0.1';
  if (overrides) {
    Object.assign(clean, overrides);
  }
  return clean;
}

export function buildHardenedDockerArgs(params: {
  hostCwd: string;
  image: string;
  command: string;
  args: string[];
}): string[] {
  const absCwd = path.resolve(params.hostCwd);
  return [
    'run',
    '--rm',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    '2g',
    '--cpus',
    '2',
    '-v',
    `${absCwd}:/workspace`,
    '-w',
    '/workspace',
    params.image,
    params.command,
    ...params.args,
  ];
}

function detectEgressBlockedSignals(output: string): string[] {
  const signals: string[] = [];
  if (/ECONNREFUSED\s+127\.0\.0\.1:9/i.test(output)) signals.push('blocked_http_egress_via_proxy');
  if (/ENOTFOUND|EAI_AGAIN/i.test(output)) signals.push('dns_blocked_in_offline_sandbox');
  if (/onUnhandledRequest|onUnhandledFrame/i.test(output)) signals.push('msw_unhandled_request_blocked');
  return signals;
}

export function runTestCommandInSandbox(req: SandboxExecRequest): Promise<SandboxExecResult> {
  const mode: IsolationMode = req.isolationMode ?? 'local-sandbox';
  const timeoutMs = req.timeoutMs ?? 60_000;

  let bin = req.command;
  let args = req.args;
  if (mode === 'docker-network-none') {
    bin = 'docker';
    args = buildHardenedDockerArgs({
      hostCwd: req.cwd,
      image: req.dockerImage ?? 'node:24-alpine',
      command: req.command,
      args: req.args,
    });
  }

  const commandDisplay = `${bin} ${args.join(' ')}`.trim();

  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(bin, args, {
      cwd: req.cwd,
      env: mode === 'local-sandbox' ? buildSanitizedEnv(req.envOverrides) : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        settled = true;
        child.kill('SIGTERM');
        const combined = `${stdout}\n${stderr}`;
        resolve({
          isolation_mode: mode,
          command_display: commandDisplay,
          exit_code: -1,
          timed_out: true,
          duration_ms: Date.now() - start,
          stdout,
          stderr: `${stderr}\n[DYTT_SANDBOX_TIMEOUT after ${timeoutMs}ms]`,
          egress_blocked_signals: detectEgressBlockedSignals(combined),
        });
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          isolation_mode: mode,
          command_display: commandDisplay,
          exit_code: -1,
          timed_out: false,
          duration_ms: Date.now() - start,
          stdout,
          stderr: `${stderr}\n${err.message}`,
          egress_blocked_signals: [],
        });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const combined = `${stdout}\n${stderr}`;
        resolve({
          isolation_mode: mode,
          command_display: commandDisplay,
          exit_code: code,
          timed_out: timedOut,
          duration_ms: Date.now() - start,
          stdout,
          stderr,
          egress_blocked_signals: detectEgressBlockedSignals(combined),
        });
      }
    });
  });
}
