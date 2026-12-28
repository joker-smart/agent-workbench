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
export function buildSlackMcpInstructionBlock(
  info: SlackMcpInfo = discoverSlackMcpInfo(),
  options?: { allowWrite?: boolean }
): string {
  const allowWrite = Boolean(options?.allowWrite);
  const replyStyleRule = [
    `- **Slack 回复风格要求**：直接、精炼地把问题本身说清楚（问题点 + 关键文件/行号 + 简明复现步骤或输入与预期差异）即可；`,
    `  - 禁止过多客套寒暄（如“麻烦确认”、“改好后我再复审，谢谢”）；`,
    `  - 禁止交代审核过程或免责声明（如“代码已拉到本地”、“文档不用拆开提交”、“用最小样本复现了”、“未跑完整测试/未核实数据库约束”等与问题本身无关的废话）。`,
  ].join('\n');

  if (allowWrite) {
    if (!info.available) {
      return [
        `[Slack MCP 能力指引] 如果当前运行环境已挂载 Slack MCP（通常名为 \`${info.serverName}\`），请直接调用 Slack MCP 将用户已确认的内容发送到指定 Slack 频道/线程，不要向用户索要 SLACK_TOKEN 环境变量。`,
        `- 回复已有线程时带上 \`channel_id\` 与 \`thread_ts\`；向频道发新消息时只传 \`channel_id\`（不要传 \`thread_ts\`）。`,
        replyStyleRule,
      ].join('\n');
    }
    const endpointNote = info.url ? `（服务名：\`${info.serverName}\`，端点：${info.url}）` : `（服务名：\`${info.serverName}\`）`;
    return [
      `[Slack MCP 能力指引] 本机已配置并授权 Slack MCP${endpointNote}。`,
      `- 用户已明确确认本次发送：请直接调用 Slack MCP 将正文发送到指定的 \`channel_id\`（回复线程时同时带上 \`thread_ts\`；频道新消息不要传 \`thread_ts\`）。不要说找不到 Slack 工具，不要向用户索要 SLACK_TOKEN 环境变量，也不要让用户切去 Orca Slack。`,
      replyStyleRule,
    ].join('\n');
  }

  const readOnlyBoundaryRule = [
    `- **权限边界（必须严格遵守）**：在当前会话中，Slack MCP **默认仅限只读操作**（如 \`slack_read_*\`、\`slack_search_*\`）。`,
    `- **严禁主动发送或回复任何 Slack 消息**：禁止自行调用任何写入/发送/回复类工具（如 \`slack_send_message\`、\`slack_post_message\`、\`slack_reply\` 等），**即使**用户在对话中说“帮我回复 Slack / 回复一下 / 发到某个频道”。`,
    `- **需要拟发 Slack 消息或回复时（无论是用户要求发送/回复，还是排查/Review 后建议回复）**：不要只在纯文本里问“确认发送吗？”，也不要调用发送工具；**必须**输出一个 \`\`\`slack-reply-draft 代码块，工作台会自动将其渲染为可编辑、一键确认发送的交互卡片：`,
    '  ```slack-reply-draft',
    '  {"channel_id":"C...或D...","thread_ts":"可选，回复线程时填；频道新消息省略或填null","recipient_name":"对方或频道名","text":"精炼的待发送中文正文"}',
    '  ```',
    `- 回复已有线程时填入对应 \`channel_id\` 和 \`thread_ts\`（或省略由工作台自动回退到当前卡片关联的 Slack 线程）；向频道发新消息时填入目标频道的 \`channel_id\` 并省略 \`thread_ts\`（或设为 \`null\`）。`,
  ].join('\n');

  if (!info.available) {
    return [
      `[Slack MCP 能力指引] 如果当前运行环境已挂载 Slack MCP（通常名为 \`${info.serverName}\`），可优先直接调用其只读工具读取 Slack 上下文，不要向用户索要 SLACK_TOKEN 环境变量。`,
      readOnlyBoundaryRule,
      replyStyleRule,
    ].join('\n');
  }
  const endpointNote = info.url ? `（服务名：\`${info.serverName}\`，端点：${info.url}）` : `（服务名：\`${info.serverName}\`）`;
  return [
    `[Slack MCP 能力指引] 本机已配置并授权 Slack MCP${endpointNote}。`,
    `- 需要读取 Slack 频道/私聊/线程消息时，可直接调用 Slack MCP 提供的只读工具（不要说找不到 Slack 工具，不要向用户索要 SLACK_TOKEN 环境变量，也不要让用户切去 Orca Slack）。`,
    readOnlyBoundaryRule,
    replyStyleRule,
  ].join('\n');
}
