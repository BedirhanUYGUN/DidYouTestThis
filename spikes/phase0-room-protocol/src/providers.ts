import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RoleId } from './types.ts';

export interface ProviderRunResult {
  provider: string;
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
  repoRoot?: string;
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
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
        resolve({ exitCode: -1, stdout, stderr: `${stderr}\n[TIMEOUT after ${opts.timeoutMs}ms]`, durationMs: Date.now() - start });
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
 * Runs OpenAI Codex CLI non-interactively with our local Room MCP server injected via `-c`.
 */
export async function runCodexWithRoomMcp(params: {
  mcp: RoomMcpBinding;
  prompt: string;
  model?: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  const mcpArgs = [
    toForwardSlash(params.mcp.serverScriptPath),
    '--db',
    toForwardSlash(params.mcp.dbPath),
    '--role',
    params.mcp.role,
  ];
  if (params.mcp.repoRoot) {
    mcpArgs.push('--repo-root', toForwardSlash(params.mcp.repoRoot));
  }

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
    timeoutMs: params.timeoutMs ?? 90_000,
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
 * Runs OpenCode CLI with an ephemeral opencode.json wiring our local Room MCP server.
 */
export async function runOpenCodeWithRoomMcp(params: {
  mcp: RoomMcpBinding;
  prompt: string;
  model: string;
  timeoutMs?: number;
}): Promise<ProviderRunResult> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-opencode-'));
  const mcpCmd = [
    process.execPath,
    params.mcp.serverScriptPath,
    '--db',
    params.mcp.dbPath,
    '--role',
    params.mcp.role,
  ];
  if (params.mcp.repoRoot) {
    mcpCmd.push('--repo-root', params.mcp.repoRoot);
  }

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
      timeoutMs: params.timeoutMs ?? 90_000,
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
      // ignore Windows temp lock cleanup errors
    }
  }
}

/**
 * Probes real Zed Agent Client Protocol (ACP) JSON-RPC 2.0 `initialize` handshake against `opencode acp`.
 */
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
          // Wait for complete JSON line
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => finish(false, { error: err.message }));

    const initReq = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientInfo: { name: 'didyoutestthis-phase0', version: '0.1.0' },
        clientCapabilities: {},
      },
    };
    child.stdin.write(`${JSON.stringify(initReq)}\n`);
  });
}

/**
 * Generates exact Claude Code CLI arguments + temp MCP config for when Claude CLI is authenticated.
 */
export function buildClaudeMcpConfig(mcp: RoomMcpBinding): Record<string, unknown> {
  const args = [mcp.serverScriptPath, '--db', mcp.dbPath, '--role', mcp.role];
  if (mcp.repoRoot) {
    args.push('--repo-root', mcp.repoRoot);
  }
  return {
    mcpServers: {
      room: {
        command: process.execPath,
        args,
      },
    },
  };
}
