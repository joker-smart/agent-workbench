import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SlackMcpInfo {
  available: boolean;
  serverName: string;
  source: string;
  url: string | null;
  pluginId: string | null;
}

/**
 * Discover configured Slack MCP server metadata across local agent configs
 * (Codex plugins / config.toml, Claude, Cursor) without reading or exposing any secrets.
 * Ensures any Agent running in the workbench always knows how to locate & invoke Slack MCP.
 */
export function discoverSlackMcpInfo(homeDir = os.homedir()): SlackMcpInfo {
  const envServerName = process.env.WORKBENCH_SLACK_MCP_NAME?.trim();
  if (envServerName) {
    return {
      available: true,
      serverName: envServerName,
      source: 'env:WORKBENCH_SLACK_MCP_NAME',
      url: null,
      pluginId: null,
    };
  }

  // 1. Check ~/.codex/config.toml for [plugins."slack@..."] or [mcp_servers.*slack*]
  const codexConfigPath = path.join(homeDir, '.codex', 'config.toml');
  if (fs.existsSync(codexConfigPath)) {
    try {
      const content = fs.readFileSync(codexConfigPath, 'utf-8');
      const activeLines = content
        .split(/\r?\n/)
        .map((l) => l.replace(/#.*$/, '').trim())
        .filter(Boolean);
      const isSectionEnabled = (headerIdx: number): boolean => {
        for (let i = headerIdx + 1; i < activeLines.length; i++) {
          if (activeLines[i].startsWith('[')) break;
          if (/^enabled\s*=\s*false$/i.test(activeLines[i])) return false;
        }
        return true;
      };

      for (let i = 0; i < activeLines.length; i++) {
        const pluginMatch = activeLines[i].match(/^\[plugins\."(slack@[^"]+)"\]$/i);
        if (pluginMatch && isSectionEnabled(i)) {
          const pluginId = pluginMatch[1];
          const pluginUrl = findCodexSlackPluginUrl(homeDir);
          return {
            available: true,
            serverName: 'slack',
            source: `codex_plugin:${pluginId}`,
            url: pluginUrl ?? 'https://mcp.slack.com/mcp',
            pluginId,
          };
        }
        const mcpMatch = activeLines[i].match(/^\[mcp_servers\.(?:"([^"]*slack[^"]*)"|([a-zA-Z0-9_-]*slack[a-zA-Z0-9_-]*))\]$/i);
        if (mcpMatch && isSectionEnabled(i)) {
          return {
            available: true,
            serverName: mcpMatch[1] || mcpMatch[2],
            source: 'codex_mcp_servers',
            url: null,
            pluginId: null,
          };
        }
      }
    } catch {
      // ignore read errors
    }
  }

  // 2. Check cached Codex Slack plugin .mcp.json directly
  const cachedUrl = findCodexSlackPluginUrl(homeDir);
  if (cachedUrl) {
    return {
      available: true,
      serverName: 'slack',
      source: 'codex_plugin_cache',
      url: cachedUrl,
      pluginId: 'slack@openai-api-curated',
    };
  }

  // 3. Check ~/.claude.json or ~/.cursor/mcp.json for generic Slack MCP server names
  for (const candidate of [path.join(homeDir, '.claude.json'), path.join(homeDir, '.cursor', 'mcp.json')]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as {
        mcpServers?: Record<string, { url?: string }>;
      };
      if (raw.mcpServers && typeof raw.mcpServers === 'object') {
        const key = Object.keys(raw.mcpServers).find((k) => k.toLowerCase().includes('slack'));
        if (key) {
          return {
            available: true,
            serverName: key,
            source: path.basename(candidate),
            url: raw.mcpServers[key]?.url ?? null,
            pluginId: null,
          };
        }
      }
    } catch {
      // ignore malformed json
    }
  }

  return {
    available: false,
    serverName: 'slack',
    source: 'not_detected',
    url: null,
    pluginId: null,
  };
}

function findCodexSlackPluginUrl(homeDir: string): string | null {
  const cacheRoot = path.join(homeDir, '.codex', 'plugins', 'cache');
  if (!fs.existsSync(cacheRoot)) return null;
  try {
    for (const org of fs.readdirSync(cacheRoot)) {
      const slackDir = path.join(cacheRoot, org, 'slack');
      if (!fs.existsSync(slackDir) || !fs.statSync(slackDir).isDirectory()) continue;
      for (const rev of fs.readdirSync(slackDir)) {
        const mcpJsonPath = path.join(slackDir, rev, '.mcp.json');
        if (!fs.existsSync(mcpJsonPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf-8')) as {
          mcpServers?: Record<string, { url?: string }>;
        };
        const url = parsed.mcpServers?.slack?.url;
        if (typeof url === 'string' && url) return url;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Provider-agnostic instruction block injected into Agent prompts so any Agent
 * (Codex or future providers) always knows to use the configured Slack MCP
 * instead of asking the user for Slack tokens or Orca Slack.
 */
export function buildSlackMcpInstructionBlock(info: SlackMcpInfo = discoverSlackMcpInfo()): string {
  if (!info.available) {
    return [
      `[Slack MCP 能力指引] 如果当前运行环境已挂载 Slack MCP（通常名为 \`${info.serverName}\`），请优先直接调用 Slack MCP 读取或回复 Slack 线程，不要向用户索要 SLACK_TOKEN 环境变量。`,
      `- 回复 Slack 消息时，务必带上原消息的 \`channel_id\` 与 \`thread_ts\` 回复到对应线程中。`,
    ].join('\n');
  }
  const endpointNote = info.url ? `（服务名：\`${info.serverName}\`，端点：${info.url}）` : `（服务名：\`${info.serverName}\`）`;
  return [
    `[Slack MCP 能力指引] 本机已配置并授权 Slack MCP${endpointNote}。`,
    `- 需要读取 Slack 频道/私聊/线程消息或回复 Slack 线程时，**必须直接调用 Slack MCP 提供的工具**（不要说找不到 Slack 工具，不要向用户索要 SLACK_TOKEN 环境变量，也不要让用户切去 Orca Slack）。`,
    `- 回复 Slack 消息时，务必带上原消息的 \`channel_id\` 与 \`thread_ts\` 回复到对应线程中，避免刷屏主频道。`,
  ].join('\n');
}
