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

const OPENCODE_BIN = process.platform === 'win32' ? 'opencode.exe' : 'opencode';

function spawnCollected(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; stdinText?: string }
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const usePipeStdin = opts.stdinText !== undefined;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: [usePipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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

    if (usePipeStdin && child.stdin) {
      child.stdin.write(opts.stdinText!);
      child.stdin.end();
    }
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
    const res = await spawnCollected(OPENCODE_BIN, args, {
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
    const child = spawn(OPENCODE_BIN, ['acp'], {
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

export interface OpenCodeModelCatalog {
  opencode_go: string[];
  opencode_free: string[];
  openai_oauth: string[];
  all: string[];
  fetched_live: boolean;
}

const FALLBACK_OPENCODE_GO_MODELS = [
  'opencode-go/deepseek-v4-pro',
  'opencode-go/deepseek-v4.1-flash',
  'opencode-go/deepseek-v4.1-flash-fast',
  'opencode-go/claude-haiku-5-5',
  'opencode-go/gemini-4-argon',
  'opencode-go/glm-5.4',
  'opencode-go/gpt-6-luna',
  'opencode-go/grok-4.7',
  'opencode-go/kimi-k3.1-pro',
  'opencode-go/minimax-m4',
  'opencode-go/qwen4-max',
];

export async function listOpenCodeModelCatalog(): Promise<OpenCodeModelCatalog> {
  const res = await spawnCollected(OPENCODE_BIN, ['models'], { cwd: os.tmpdir(), timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    return {
      opencode_go: FALLBACK_OPENCODE_GO_MODELS,
      opencode_free: ['opencode/deepseek-v4.1-flash-free'],
      openai_oauth: [],
      all: [...FALLBACK_OPENCODE_GO_MODELS, 'opencode/deepseek-v4.1-flash-free'],
      fetched_live: false,
    };
  }
  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes('/') && !l.startsWith('http'));

  const opencodeGo = lines.filter((l) => l.startsWith('opencode-go/'));
  const opencodeFree = lines.filter((l) => l.startsWith('opencode/'));
  const openaiOauth = lines.filter((l) => l.startsWith('openai/'));
  const resolvedGo = opencodeGo.length > 0 ? opencodeGo : FALLBACK_OPENCODE_GO_MODELS;

  return {
    opencode_go: resolvedGo,
    opencode_free: opencodeFree,
    openai_oauth: openaiOauth,
    all: [...resolvedGo, ...opencodeFree, ...openaiOauth],
    fetched_live: opencodeGo.length > 0 || opencodeFree.length > 0 || openaiOauth.length > 0,
  };
}

export async function listOpenCodeGoModels(): Promise<string[]> {
  const catalog = await listOpenCodeModelCatalog();
  return catalog.opencode_go;
}

export async function runRoleWithProvider(params: {
  provider: ProviderKind;
  model: string;
  mcp: RoomMcpBinding;
  prompt: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  if (params.provider === 'codex-cli') {
    return runCodexWithRoomMcp({
      mcp: params.mcp,
      prompt: params.prompt,
      model: !params.model || params.model === 'codex-default' ? undefined : params.model,
      cwd: params.cwd,
      timeoutMs: params.timeoutMs,
    });
  }
  if (params.provider === 'claude-cli') {
    return runClaudeWithRoomMcp({
      mcp: params.mcp,
      prompt: params.prompt,
      model: !params.model || params.model === 'claude-default' ? undefined : params.model,
      cwd: params.cwd,
      timeoutMs: params.timeoutMs,
    });
  }
  return runOpenCodeWithRoomMcp({
    mcp: params.mcp,
    prompt: params.prompt,
    model: params.model || 'opencode-go/deepseek-v4.1-flash-fast',
    timeoutMs: params.timeoutMs,
  });
}

export async function detectInstalledProviders(): Promise<LocalProviderProbe[]> {
  const candidates: Array<{ name: LocalProviderProbe['name']; cmd: string; args: string[] }> = [
    { name: 'codex', cmd: 'codex', args: ['--version'] },
    { name: 'opencode', cmd: OPENCODE_BIN, args: ['--version'] },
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
