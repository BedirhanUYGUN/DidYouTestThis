import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderKind, RoleId } from '../../core/src/index.ts';

export interface ProviderRunResult {
  provider: ProviderKind;
  model: string;
  role: RoleId;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface RoomMcpBinding {
  serverScriptPath: string;
  dbPath: string;
  role: RoleId;
  repoRoots?: string[];
}

export interface LocalProviderProbe {
  name: 'codex' | 'opencode' | 'claude' | 'docker';
  installed: boolean;
  version: string | null;
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

function buildMcpArgs(mcp: RoomMcpBinding, forwardSlashes = false): string[] {
  const fmt = (v: string) => (forwardSlashes ? toForwardSlash(v) : v);
  const args = [fmt(mcp.serverScriptPath), '--db', fmt(mcp.dbPath), '--role', mcp.role];
  for (const root of mcp.repoRoots ?? []) {
    args.push('--repo-root', fmt(root));
  }
  return args;
}

function spawnCollected(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; stdinText?: string }
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        resolve({
          exitCode: -1,
          stdout,
          stderr: `${stderr}\n[TIMEOUT after ${opts.timeoutMs}ms]`,
          durationMs: Date.now() - start,
        });
      }
    }, opts.timeoutMs);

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
        resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${err.message}`, durationMs: Date.now() - start });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - start });
      }
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

/**
 * Production Codex CLI adapter incorporating Phase 0 verified rules:
 * - Always passes `--ignore-user-config` so personal MCP/model overrides never leak.
 * - Explicitly approves our role-scoped local Room MCP server tools.
 */
export async function runCodexWithRoomMcp(params: {
  mcp: RoomMcpBinding;
  prompt: string;
  model?: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  const mcpArgs = buildMcpArgs(params.mcp, true);
  const tomlArgs = `[${mcpArgs.map((a) => JSON.stringify(a)).join(', ')}]`;
  const args = [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--json',
    '-c',
    `mcp_servers.room.command=${JSON.stringify(toForwardSlash(process.execPath))}`,
    '-c',
    `mcp_servers.room.args=${tomlArgs}`,
    '-c',
    'mcp_servers.room.default_tools_approval_mode="approve"',
  ];
  if (params.model) {
    args.push('-m', params.model);
  }
  args.push('-');

  const res = await spawnCollected('codex', args, {
    cwd: params.cwd,
    timeoutMs: params.timeoutMs ?? 120_000,
    stdinText: params.prompt,
  });

  return {
    provider: 'codex-cli',
    model: params.model ?? 'codex-default',
    role: params.mcp.role,
    ...res,
  };
}

/**
 * Production OpenCode adapter (`opencode run` with ephemeral `opencode.json` Room MCP config).
 */
export async function runOpenCodeWithRoomMcp(params: {
  mcp: RoomMcpBinding;
  prompt: string;
  model: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-opencode-'));
  const mcpCmd = [process.execPath, ...buildMcpArgs(params.mcp, false)];
  const config = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      room: {
        type: 'local',
        command: mcpCmd,
        enabled: true,
      },
    },
  };
  fs.writeFileSync(path.join(tmpDir, 'opencode.json'), JSON.stringify(config, null, 2), 'utf8');

  try {
    const args = ['run', '--model', params.model, '--format', 'json', '--auto', params.prompt];
    const res = await spawnCollected('opencode', args, {
      cwd: tmpDir,
      timeoutMs: params.timeoutMs ?? 120_000,
    });
    return {
      provider: 'opencode-run',
      model: params.model,
      role: params.mcp.role,
      ...res,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows lock cleanup tolerance
    }
  }
}

/**
 * Production Claude Code CLI adapter (`claude -p --strict-mcp-config`).
 */
export async function runClaudeWithRoomMcp(params: {
  mcp: RoomMcpBinding;
  prompt: string;
  model?: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-claude-'));
  const mcpConfigPath = path.join(tmpDir, 'mcp-room.json');
  const mcpConfig = {
    mcpServers: {
      room: {
        command: process.execPath,
        args: buildMcpArgs(params.mcp, false),
      },
    },
  };
  fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

  try {
    const args = [
      '-p',
      '--output-format',
      'json',
      '--mcp-config',
      mcpConfigPath,
      '--strict-mcp-config',
    ];
    if (params.model) {
      args.push('--model', params.model);
    }
    const res = await spawnCollected('claude', args, {
      cwd: params.cwd,
      timeoutMs: params.timeoutMs ?? 120_000,
      stdinText: params.prompt,
    });
    return {
      provider: 'claude-cli',
      model: params.model ?? 'claude-default',
      role: params.mcp.role,
      ...res,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore cleanup error
    }
  }
}

export function probeOpenCodeAcpHandshake(timeoutMs = 15_000): Promise<{
  ok: boolean;
  durationMs: number;
  response: unknown;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn('opencode', ['acp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let done = false;

    const finish = (ok: boolean, response: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve({ ok, durationMs: Date.now() - start, response, stderr });
    };

    const timer = setTimeout(() => finish(false, { error: 'timeout', stdout }), timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      for (const line of stdout.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          const parsed = JSON.parse(t);
          if (parsed.id === 1 && parsed.result) {
            finish(true, parsed);
            return;
          }
        } catch {
          // Wait for complete line
        }
      }
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err) => finish(false, { error: err.message }));

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'didyoutestthis', version: '0.1.0' },
          clientCapabilities: {},
        },
      })}\n`
    );
  });
}

const FALLBACK_OPENCODE_GO_MODELS = [
  'opencode-go/deepseek-v4.1-flash-fast',
  'opencode-go/claude-haiku-5-5',
  'opencode-go/gemini-4-argon',
  'opencode-go/kimi-k3.1-pro-fast',
  'opencode-go/glm-5.4',
  'opencode-go/gpt-5.6-luna',
];

export async function listOpenCodeGoModels(): Promise<string[]> {
  const res = await spawnCollected('opencode', ['models'], { cwd: os.tmpdir(), timeoutMs: 6_000 });
  if (res.exitCode !== 0) return FALLBACK_OPENCODE_GO_MODELS;
  const models = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('opencode-go/'));
  return models.length > 0 ? models : FALLBACK_OPENCODE_GO_MODELS;
}

export async function detectInstalledProviders(): Promise<LocalProviderProbe[]> {
  const candidates: Array<{ name: LocalProviderProbe['name']; cmd: string; args: string[] }> = [
    { name: 'codex', cmd: 'codex', args: ['--version'] },
    { name: 'opencode', cmd: 'opencode', args: ['--version'] },
    { name: 'claude', cmd: 'claude', args: ['--version'] },
    { name: 'docker', cmd: 'docker', args: ['--version'] },
  ];
  const results = await Promise.all(
    candidates.map(async (c) => {
      const res = await spawnCollected(c.cmd, c.args, { cwd: os.tmpdir(), timeoutMs: 5_000 });
      const line = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] ?? null;
      return {
        name: c.name,
        installed: res.exitCode === 0,
        version: res.exitCode === 0 ? line : null,
      };
    })
  );
  return results;
}
