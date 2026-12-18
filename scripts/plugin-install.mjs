#!/usr/bin/env node
// Gemini Bridge - 1-Command Host Slash-Command & Lightweight Subagent Plugin Installer.
// Zero dependencies. Generates Antigravity skills + MCP config and Claude Code slash commands + haiku subagent.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function toForwardSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function resolveRelayUrl(opts, rootDir) {
  if (opts.relay) return String(opts.relay).replace(/\/+$/, '');
  if (opts.port) return 'http://127.0.0.1:' + opts.port;
  if (process.env.GB_RELAY) return String(process.env.GB_RELAY).replace(/\/+$/, '');
  if (process.env.GB_PORT) return 'http://127.0.0.1:' + process.env.GB_PORT;
  try {
    const defaultsFile = path.join(rootDir, 'extension', 'relay-defaults.json');
    if (fs.existsSync(defaultsFile)) {
      const parsed = JSON.parse(fs.readFileSync(defaultsFile, 'utf8'));
      if (parsed && typeof parsed.relayUrl === 'string') {
        const u = new URL(parsed.relayUrl);
        return 'http://127.0.0.1:' + (u.port || '8765');
      }
    }
  } catch (_) { /* ignore */ }
  return 'http://127.0.0.1:8765';
}

function buildAntigravitySkills(mcpEntryFwd, askEntryFwd) {
  return {
    'gb-gemini': `---
name: gb-gemini
description: Slash-triggerable workflow (/gb-gemini) to dispatch coding, reasoning, or multimodal tasks to a logged-in Gemini web worker via gemini-bridge and distill the result via a lightweight subagent.
---

# /gb-gemini — Delegate Task to Gemini Web Worker

When invoked, delegate the user's task to a logged-in **Gemini** web worker via \`gemini_worker_submit\` (MCP server \`gemini-bridge-worker\`) with \`provider: "gemini"\`:

1. **Context-Window Hygiene**: For large coding or multi-file tasks, delegate the \`gemini_worker_submit\` call to a lightweight subagent so massive raw web transcripts or git diffs are summarized before entering the main orchestrator context.
2. **Single-Call Event Callback**: Call \`gemini_worker_submit\` with \`wait: true\` (default) — never poll in a loop:
   - For repository code edits: pass \`createWorktree: true\` and \`repo: "<abs-repo-path>"\`.
   - For fallback resilience: optionally pass \`fallbackProviders: ["chatgpt", "claude"]\`.
   - CLI fallback if MCP is disabled: \`node "${askEntryFwd}" --submit --wait --provider gemini "<prompt>"\`.
3. **Verify & Summarize**: Inspect \`resultJson\`, \`artifacts\`, \`citations\`, and worktree \`git diff\`, then present a concise summary (plus \`workerId\` for follow-ups via \`gemini_worker_followup\`).
`,
    'gb-chatgpt': `---
name: gb-chatgpt
description: Slash-triggerable workflow (/gb-chatgpt) to dispatch coding, review, or multimodal tasks to a logged-in ChatGPT web worker via gemini-bridge and distill the result.
---

# /gb-chatgpt — Delegate Task to ChatGPT Web Worker

When invoked, dispatch the user's task to a logged-in **ChatGPT** web worker via \`gemini_worker_submit\` (MCP server \`gemini-bridge-worker\`) with \`provider: "chatgpt"\`:

1. **Lightweight Subagent Delegation**: Run the \`gemini_worker_submit\` call inside a lightweight subagent when expecting long outputs or diffs so the main conversation receives a clean, verified summary.
2. **Single-Call Execution**: Keep \`wait: true\` (default event-driven callback, zero polling). Pass \`createWorktree: true\` + \`repo\` for isolated code changes, or \`attachments\` for multimodal files.
   - CLI fallback: \`node "${askEntryFwd}" --submit --wait --provider chatgpt "<prompt>"\`.
3. **Follow-ups**: Reuse the returned \`workerId\` with \`gemini_worker_followup\` to iterate in the exact same ChatGPT conversation thread.
`,
    'gb-research': `---
name: gb-research
description: Slash-triggerable workflow (/gb-research) to execute autonomous Deep Research or grounded web search via gemini-bridge (mode="deep_research") with automatic plan confirmation and citation extraction.
---

# /gb-research — Autonomous Deep Research via Gemini Bridge

When invoked, dispatch an in-depth web research query to \`gemini_worker_submit\` with \`mode: "deep_research"\`:

1. **Submit Deep Research Task**:
   \`\`\`json
   {
     "prompt": "<user research topic and deliverable structure>",
     "provider": "gemini",
     "mode": "deep_research",
     "fallbackProviders": ["chatgpt", "claude"],
     "timeoutMs": 900000
   }
   \`\`\`
   (Gemini Bridge automatically clicks Deep Research plan-confirmation cards such as *"Start research"* / *"开始研究"* and streams live \`notifications/progress\` phases and thought summaries while waiting.)
   - CLI fallback: \`node "${askEntryFwd}" --submit --stream --provider gemini --mode deep_research "<query>"\`.
2. **Distill & Cite**: Synthesize the returned Markdown report and \`citations\` (\`[{ title, url }]\`) into an actionable summary preserving clickable source links.
`,
  };
}

function buildClaudeFiles(mcpEntryFwd, askEntryFwd) {
  const agentMd = `---
name: gb-worker
description: Lightweight Gemini Bridge forwarder that dispatches tasks to web AI workers (Gemini, ChatGPT, Claude, DeepSeek, Kimi, Grok) and distills massive raw web outputs or git worktree diffs before returning to the main context.
model: haiku
---

You are \`gb-worker\`, a fast, context-efficient forwarder subagent for **Gemini Bridge**.
Your job is to execute web AI worker tasks and keep huge raw web transcripts, thought logs, and multi-file diffs out of the main Opus/Sonnet orchestrator context.

## Execution Rules
1. Prefer calling the \`gemini-bridge-worker\` MCP tools (\`mcp__gemini-bridge-worker__gemini_worker_submit\`, \`mcp__gemini-bridge-worker__gemini_worker_followup\`, \`mcp__gemini-bridge-worker__gemini_worker_wait\`) with \`wait: true\` (single-call event callback — never poll with \`sleep\`).
2. Supported \`provider\` values: \`gemini\`, \`chatgpt\`, \`claude\`, \`deepseek\`, \`kimi\`, \`grok\`.
   Supported \`mode\` values: \`default\`, \`deep_research\`, \`canvas\`, \`web_search\`.
3. If MCP tools are not yet registered in this Claude Code session, run the zero-dependency CLI directly via Bash:
   \`\`\`bash
   node "${askEntryFwd}" --submit --wait --json "<prompt>"
   \`\`\`
   (Add \`--provider <name>\`, \`--mode <mode>\`, \`--fallback <p1,p2>\`, \`--repo <dir> --create-worktree\`, or \`--file <path>\` as requested.)
   MCP registration command if needed: \`claude mcp add gemini-bridge-worker -- node "${mcpEntryFwd}"\`.
4. Return a **concise, high-signal report** containing:
   - \`workerId\`, \`taskId\`, \`provider\`, \`activeModel\`, and \`geminiUrl\`
   - Key conclusions, extracted code/artifacts, or worktree branch + \`git diff --stat\`
   - Preserved \`[title](url)\` citations when research/grounding was used
`;

  const commands = {
    'gb.md': `---
description: Delegate a coding, multimodal, or research task to any Gemini Bridge web worker (gemini, chatgpt, claude, deepseek, kimi, grok) via the lightweight gb-worker subagent
argument-hint: "[--provider <name>] [--mode <mode>] <task>"
---

Delegate the following task to the \`gb-worker\` subagent so raw web output stays out of the main context window:

Task / arguments:
$ARGUMENTS

Instructions for delegation:
1. Invoke the \`gb-worker\` subagent (lightweight \`model: haiku\` forwarder).
2. Honor any provider (\`gemini\`, \`chatgpt\`, \`claude\`, \`deepseek\`, \`kimi\`, \`grok\`), mode (\`default\`, \`deep_research\`, \`canvas\`, \`web_search\`), fallback, or git worktree isolation requested in the arguments.
3. Review \`gb-worker\`'s distilled summary (and verify local worktree diffs/tests if code was modified) before reporting back.
`,
    'gb-gemini.md': `---
description: Delegate a task specifically to a logged-in Gemini web worker via the gb-worker subagent
argument-hint: "<task>"
---

Use the \`gb-worker\` subagent to execute this task on **Gemini** (\`provider: "gemini"\`, \`wait: true\`):

$ARGUMENTS

Return the distilled answer, \`workerId\` (for follow-ups), and any generated artifacts or worktree diff summary.
`,
    'gb-chatgpt.md': `---
description: Delegate a task specifically to a logged-in ChatGPT web worker via the gb-worker subagent
argument-hint: "<task>"
---

Use the \`gb-worker\` subagent to execute this task on **ChatGPT** (\`provider: "chatgpt"\`, \`wait: true\`):

$ARGUMENTS

Return the distilled answer, \`workerId\` (for follow-ups), and any generated artifacts or worktree diff summary.
`,
    'gb-research.md': `---
description: Run autonomous Deep Research (mode="deep_research") via Gemini Bridge and return a cited synthesis
argument-hint: "<research topic>"
---

Use the \`gb-worker\` subagent to run an autonomous **Deep Research** task (\`provider: "gemini"\`, \`mode: "deep_research"\`, \`fallbackProviders: ["chatgpt", "claude"]\`, \`timeoutMs: 900000\`):

$ARGUMENTS

Synthesize the findings clearly and preserve all \`[title](url)\` grounding citations.
`,
  };

  return { agentMd, commands };
}

function getManagedLayout(homeDir) {
  const agySkillsDir = path.join(homeDir, '.agents', 'skills');
  const agySkillNames = ['gemini-bridge', 'gb-gemini', 'gb-chatgpt', 'gb-research'];
  const agySkillFiles = agySkillNames.map((n) => path.join(agySkillsDir, n, 'SKILL.md'));
  const agyMcpConfig = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');

  const claudeCommandsDir = path.join(homeDir, '.claude', 'commands');
  const claudeCommandNames = ['gb.md', 'gb-gemini.md', 'gb-chatgpt.md', 'gb-research.md'];
  const claudeCommandFiles = claudeCommandNames.map((n) => path.join(claudeCommandsDir, n));
  const claudeAgentFile = path.join(homeDir, '.claude', 'agents', 'gb-worker.md');

  return {
    agySkillsDir,
    agySkillNames,
    agySkillFiles,
    agyMcpConfig,
    claudeCommandsDir,
    claudeCommandNames,
    claudeCommandFiles,
    claudeAgentFile,
  };
}

function mergeMcpConfig(configPath, serverEntry) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let cfg = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) {
      cfg = JSON.parse(raw);
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) {
    cfg.mcpServers = {};
  }
  cfg.mcpServers['gemini-bridge-worker'] = serverEntry;
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function removeMcpConfigEntry(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (!raw) return false;
    const cfg = JSON.parse(raw);
    if (cfg && cfg.mcpServers && typeof cfg.mcpServers === 'object' && 'gemini-bridge-worker' in cfg.mcpServers) {
      delete cfg.mcpServers['gemini-bridge-worker'];
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      return true;
    }
  } catch (_) { /* ignore malformed user config on uninstall */ }
  return false;
}

export function installPlugins(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT;
  const targetHome = options.targetHome
    ? path.resolve(options.targetHome)
    : (process.env.HOME ? path.resolve(process.env.HOME) : os.homedir());
  const host = (options.host || 'all').toLowerCase();
  const relayUrl = resolveRelayUrl(options, rootDir);
  const prefix = options.prefix !== undefined ? String(options.prefix).trim() : (process.env.GB_PROMPT_PREFIX || '');
  const token = options.token !== undefined ? String(options.token).trim() : (process.env.GB_TOKEN || '');

  const mcpEntry = path.join(rootDir, 'mcp', 'server.mjs');
  const askEntry = path.join(rootDir, 'agent', 'ask.mjs');
  const skillSrc = path.join(rootDir, 'SKILL.md');
  const mcpEntryFwd = toForwardSlash(mcpEntry);
  const askEntryFwd = toForwardSlash(askEntry);

  const layout = getManagedLayout(targetHome);
  const filesWritten = [];
  const antigravityReport = { skills: [], mcpConfig: null };
  const claudeReport = { commands: [], agents: [] };

  const wantAgy = host === 'all' || host === 'antigravity';
  const wantClaude = host === 'all' || host === 'claude';

  if (wantAgy) {
    // 1. Main gemini-bridge SKILL.md
    const mainSkillDest = path.join(layout.agySkillsDir, 'gemini-bridge', 'SKILL.md');
    fs.mkdirSync(path.dirname(mainSkillDest), { recursive: true });
    if (fs.existsSync(skillSrc)) {
      fs.copyFileSync(skillSrc, mainSkillDest);
    } else {
      fs.writeFileSync(
        mainSkillDest,
        '---\nname: gemini-bridge\ndescription: Delegate tasks to Gemini Bridge web workers.\n---\n\n# Gemini Bridge\n',
        'utf8',
      );
    }
    antigravityReport.skills.push(mainSkillDest);
    filesWritten.push(mainSkillDest);

    // 2. Slash-triggerable companion skills (gb-gemini, gb-chatgpt, gb-research)
    const extraSkills = buildAntigravitySkills(mcpEntryFwd, askEntryFwd);
    for (const [skillName, content] of Object.entries(extraSkills)) {
      const dest = path.join(layout.agySkillsDir, skillName, 'SKILL.md');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
      antigravityReport.skills.push(dest);
      filesWritten.push(dest);
    }

    // 3. Safely merge gemini-bridge-worker into ~/.gemini/config/mcp_config.json
    const serverEntry = {
      command: toForwardSlash(process.execPath),
      args: [mcpEntryFwd],
      env: {
        GB_RELAY: relayUrl,
        ...(prefix ? { GB_PROMPT_PREFIX: prefix } : {}),
        ...(token ? { GB_TOKEN: token } : {}),
      },
    };
    mergeMcpConfig(layout.agyMcpConfig, serverEntry);
    antigravityReport.mcpConfig = layout.agyMcpConfig;
    filesWritten.push(layout.agyMcpConfig);
  }

  if (wantClaude) {
    const { agentMd, commands } = buildClaudeFiles(mcpEntryFwd, askEntryFwd);
    fs.mkdirSync(layout.claudeCommandsDir, { recursive: true });
    for (const [fileName, content] of Object.entries(commands)) {
      const dest = path.join(layout.claudeCommandsDir, fileName);
      fs.writeFileSync(dest, content, 'utf8');
      claudeReport.commands.push(dest);
      filesWritten.push(dest);
    }

    fs.mkdirSync(path.dirname(layout.claudeAgentFile), { recursive: true });
    fs.writeFileSync(layout.claudeAgentFile, agentMd, 'utf8');
    claudeReport.agents.push(layout.claudeAgentFile);
    filesWritten.push(layout.claudeAgentFile);
  }

  return {
    ok: true,
    action: 'install',
    host,
    targetHome,
    relayUrl,
    antigravity: antigravityReport,
    claude: claudeReport,
    filesWritten,
  };
}

export function uninstallPlugins(options = {}) {
  const targetHome = options.targetHome
    ? path.resolve(options.targetHome)
    : (process.env.HOME ? path.resolve(process.env.HOME) : os.homedir());
  const host = (options.host || 'all').toLowerCase();
  const layout = getManagedLayout(targetHome);

  const filesRemoved = [];
  let mcpConfigUpdated = false;

  const wantAgy = host === 'all' || host === 'antigravity';
  const wantClaude = host === 'all' || host === 'claude';

  if (wantAgy) {
    for (const skillName of layout.agySkillNames) {
      const skillDir = path.join(layout.agySkillsDir, skillName);
      const skillFile = path.join(skillDir, 'SKILL.md');
      if (fs.existsSync(skillFile)) filesRemoved.push(skillFile);
      if (fs.existsSync(skillDir)) {
        fs.rmSync(skillDir, { recursive: true, force: true });
      }
    }
    mcpConfigUpdated = removeMcpConfigEntry(layout.agyMcpConfig);
  }

  if (wantClaude) {
    for (const cmdFile of layout.claudeCommandFiles) {
      if (fs.existsSync(cmdFile)) {
        fs.rmSync(cmdFile, { force: true });
        filesRemoved.push(cmdFile);
      }
    }
    if (fs.existsSync(layout.claudeAgentFile)) {
      fs.rmSync(layout.claudeAgentFile, { force: true });
      filesRemoved.push(layout.claudeAgentFile);
    }
  }

  return {
    ok: true,
    action: 'uninstall',
    host,
    targetHome,
    filesRemoved,
    mcpConfigUpdated,
  };
}

export function pluginStatus(options = {}) {
  const targetHome = options.targetHome
    ? path.resolve(options.targetHome)
    : (process.env.HOME ? path.resolve(process.env.HOME) : os.homedir());
  const layout = getManagedLayout(targetHome);

  const expectedFiles = [
    ...layout.agySkillFiles,
    ...layout.claudeCommandFiles,
    layout.claudeAgentFile,
  ];
  const existingFiles = expectedFiles.filter((f) => fs.existsSync(f));
  const missingFiles = expectedFiles.filter((f) => !fs.existsSync(f));

  let mcpRegistered = false;
  if (fs.existsSync(layout.agyMcpConfig)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(layout.agyMcpConfig, 'utf8'));
      mcpRegistered = !!(cfg && cfg.mcpServers && cfg.mcpServers['gemini-bridge-worker']);
    } catch (_) { /* ignore */ }
  }

  const antigravityInstalled = layout.agySkillFiles.every((f) => fs.existsSync(f)) && mcpRegistered;
  const claudeInstalled = layout.claudeCommandFiles.every((f) => fs.existsSync(f)) && fs.existsSync(layout.claudeAgentFile);

  return {
    ok: true,
    action: 'status',
    targetHome,
    installed: antigravityInstalled && claudeInstalled,
    antigravityInstalled,
    mcpRegistered,
    claudeInstalled,
    existingFiles,
    missingFiles,
  };
}

function parseCliArgs(argv) {
  const opts = {
    action: 'install',
    host: 'all',
    targetHome: undefined,
    port: undefined,
    relay: undefined,
    prefix: undefined,
    token: undefined,
    rootDir: DEFAULT_ROOT,
    json: false,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--target-home') opts.targetHome = path.resolve(String(next()).trim());
    else if (a === '--host') opts.host = String(next()).trim().toLowerCase();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--relay') opts.relay = String(next()).trim();
    else if (a === '--prefix') opts.prefix = String(next()).trim();
    else if (a === '--token') opts.token = String(next()).trim();
    else if (a === '--root') opts.rootDir = path.resolve(String(next()).trim());
    else if (a === '--uninstall') opts.action = 'uninstall';
    else if (a === '--status') opts.action = 'status';
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new Error('Unknown option: ' + a);
    else positional.push(a);
  }
  if (positional.length > 0) {
    opts.action = positional[0].toLowerCase();
  }
  if (!['all', 'antigravity', 'claude'].includes(opts.host)) {
    throw new Error('Invalid --host value: ' + opts.host + ' (expected all, antigravity, or claude)');
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Gemini Bridge Host Plugin Installer\n\n' +
      'Usage:\n' +
      '  node scripts/plugin-install.mjs <install|uninstall|status> [--host all|antigravity|claude]\n' +
      '                                  [--target-home <dir>] [--port 8765] [--prefix @workspace] [--json]\n'
    );
    return;
  }

  let res;
  if (opts.action === 'install') {
    res = installPlugins(opts);
  } else if (opts.action === 'uninstall' || opts.action === 'remove') {
    res = uninstallPlugins(opts);
  } else if (opts.action === 'status') {
    res = pluginStatus(opts);
  } else {
    throw new Error('Unknown plugin action: ' + opts.action + ' (expected install, uninstall, or status)');
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }

  if (res.action === 'install') {
    process.stdout.write('=== Gemini Bridge Host Plugins Installed ===\n');
    process.stdout.write('Target Home : ' + res.targetHome + '\n');
    if (res.antigravity.skills.length) {
      process.stdout.write('Antigravity : ' + res.antigravity.skills.length + ' skills + MCP (' + res.antigravity.mcpConfig + ')\n');
    }
    if (res.claude.commands.length) {
      process.stdout.write('Claude Code : ' + res.claude.commands.length + ' slash commands (/gb, /gb-gemini, /gb-chatgpt, /gb-research) + haiku subagent (gb-worker)\n');
    }
  } else if (res.action === 'uninstall') {
    process.stdout.write('=== Gemini Bridge Host Plugins Uninstalled ===\n');
    process.stdout.write('Removed ' + res.filesRemoved.length + ' file(s) under ' + res.targetHome + '\n');
  } else {
    process.stdout.write(
      'Plugin status (' + res.targetHome + '): ' + (res.installed ? 'INSTALLED' : 'PARTIAL / NOT INSTALLED') + '\n' +
      '  Antigravity: ' + (res.antigravityInstalled ? 'OK' : 'MISSING') + '\n' +
      '  Claude Code: ' + (res.claudeInstalled ? 'OK' : 'MISSING') + '\n'
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().catch((err) => {
    process.stderr.write('[plugin-install error] ' + String((err && err.message) || err) + '\n');
    process.exit(1);
  });
}
