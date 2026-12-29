#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pluginRoot = path.join(repoRoot, 'plugin');
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is not set.');

  const forceBuild = process.argv.includes('--build');
  const requiredFiles = [
    '.codex-plugin/plugin.json',
    '.mcp.json',
    'bin/caliper-mcp',
    'bin/caliper-mcp-launcher',
    'assets/workspace.html',
    'assets/composer-icon.svg',
    'assets/logo.svg',
    'assets/logo-dark.svg',
    'assets/wasm/occt-import-js.js',
    'assets/wasm/occt-import-js.wasm',
    'assets/wasm/draco/draco_wasm_wrapper.js',
    'assets/wasm/draco/draco_decoder.wasm',
    'assets/wasm/rhino3dm/rhino3dm.js',
    'assets/wasm/rhino3dm/rhino3dm.wasm',
    'assets/wasm/exotic-loaders.js',
    'assets/examples/calibration-cube.stl',
    'assets/examples/dovetail-assembly.3mf',
    'THIRD_PARTY_NOTICES.md',
    'THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md',
    'THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs',
    'THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt',
    'skills/caliper/SKILL.md',
  ];

  function newestMtimeMs(targetPath) {
    if (!existsSync(targetPath)) return 0;
    const st = statSync(targetPath);
    if (!st.isDirectory()) return st.mtimeMs;
    let max = st.mtimeMs;
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target' || entry.name === '.git' || entry.name === '.jj') continue;
      const child = newestMtimeMs(path.join(targetPath, entry.name));
      if (child > max) max = child;
    }
    return max;
  }

  function isBuildStale() {
    const binPath = path.join(pluginRoot, 'bin/caliper-mcp');
    const htmlPath = path.join(pluginRoot, 'assets/workspace.html');
    const localChecksumsPath = path.join(pluginRoot, 'bin/local-checksums.txt');
    if (!existsSync(binPath) || !existsSync(htmlPath)) return true;
    const binMtime = statSync(binPath).mtimeMs;
    const htmlMtime = statSync(htmlPath).mtimeMs;
    const rustNewest = Math.max(
      newestMtimeMs(path.join(repoRoot, 'Cargo.toml')),
      newestMtimeMs(path.join(repoRoot, 'Cargo.lock')),
      newestMtimeMs(path.join(repoRoot, 'crates')),
    );
    const webNewest = newestMtimeMs(path.join(repoRoot, 'web', 'src'));
    if (rustNewest > binMtime || webNewest > htmlMtime) return true;
    if (existsSync(localChecksumsPath)) {
      const csMtime = statSync(localChecksumsPath).mtimeMs;
      if (binMtime > csMtime || htmlMtime > csMtime) return true;
    }
    return false;
  }

  const missingBefore = requiredFiles.filter((rel) => !existsSync(path.join(pluginRoot, rel)));
  if (forceBuild || missingBefore.length > 0 || isBuildStale()) {
    run('bash', [path.join(repoRoot, 'scripts', 'build.sh')], repoRoot);
  }
  const missingAfter = requiredFiles.filter((rel) => !existsSync(path.join(pluginRoot, rel)));
  if (missingAfter.length > 0) {
    throw new Error(`Incomplete Caliper plugin bundle. Missing: ${missingAfter.join(', ')}`);
  }
  const manifest = JSON.parse(readFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  const pluginName = manifest.name;
  const pluginVersion = manifest.version;
  const expectedVersion = `caliper ${pluginVersion}`;
  const verCheck = spawnSync(path.join(pluginRoot, 'bin', 'caliper-mcp'), ['--version'], { encoding: 'utf8' });
  if (verCheck.status !== 0 || verCheck.stdout.trim() !== expectedVersion) {
    throw new Error(`Staged caliper-mcp binary version mismatch: expected "${expectedVersion}", got status=${verCheck.status} stdout="${(verCheck.stdout || '').trim()}" stderr="${(verCheck.stderr || '').trim()}"`);
  }
  const mcpPayload = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'caliper-installer', version: pluginVersion } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
  const launcherCheck = spawnSync(
    path.join(pluginRoot, 'bin', 'caliper-mcp-launcher'),
    ['--stdio'],
    { input: mcpPayload, encoding: 'utf8', timeout: 10000 },
  );
  if (launcherCheck.status !== 0) {
    throw new Error(`Staged caliper-mcp-launcher handshake failed: ${(launcherCheck.stderr || launcherCheck.stdout || '').trim()}`);
  }
  const mcpLines = launcherCheck.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const initResp = mcpLines.find((m) => m.id === 1);
  const toolsResp = mcpLines.find((m) => m.id === 2);
  if (initResp?.result?.serverInfo?.version !== pluginVersion || !Array.isArray(toolsResp?.result?.tools) || toolsResp.result.tools.length < 9) {
    throw new Error(`Staged caliper-mcp-launcher MCP handshake returned unexpected payload: ${launcherCheck.stdout.slice(0, 400)}`);
  }
  const marketplaceName = 'caliper-local';
  const pluginId = `${pluginName}@${marketplaceName}`;

  const marketplaceRoot = path.join(home, '.codex', 'plugins', `${marketplaceName}-marketplace`);
  const marketplacePath = path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json');
  const stagedPluginRoot = path.join(marketplaceRoot, 'plugins', pluginName);
  const codexConfigPath = path.join(home, '.codex', 'config.toml');
  const cacheRoot = path.join(home, '.codex', 'plugins', 'cache', marketplaceName, pluginName, pluginVersion);

  async function stagePlugin() {
    await rm(stagedPluginRoot, { recursive: true, force: true });
    await mkdir(stagedPluginRoot, { recursive: true });
    run('rsync', ['-a', '--delete', '--exclude=.DS_Store', `${pluginRoot}/`, `${stagedPluginRoot}/`], repoRoot);
  }

  async function writeMarketplace() {
    await mkdir(path.dirname(marketplacePath), { recursive: true });
    const data = {
      name: marketplaceName,
      interface: { displayName: 'Caliper' },
      plugins: [{
        name: pluginName,
        source: { source: 'local', path: `./plugins/${pluginName}` },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX'] },
        category: 'Engineering & Design',
      }],
    };
    await writeFile(marketplacePath, `${JSON.stringify(data, null, 2)}\n`);
  }

  await stagePlugin();
  await writeMarketplace();

  const codexBin = findCodexBinary();
  let installedPath = cacheRoot;
  let method = 'cache-fallback';
  let verifiedEnabled = 'unknown';
  let verifiedVersion = false;

  if (codexBin) {
    runCodexJson(codexBin, ['plugin', 'marketplace', 'add', marketplaceRoot, '--json']);
    await stagePlugin();
    const payload = runCodexJson(codexBin, ['plugin', 'add', pluginId, '--json']);
    installedPath = payload.installedPath || cacheRoot;
    method = 'codex-cli';
    await ensureConfigEnabled();
    const listRes = spawnSync(codexBin, ['plugin', 'list', '--json'], { cwd: repoRoot, encoding: 'utf8', timeout: 8000 });
    const cfg = existsSync(codexConfigPath) ? await readFile(codexConfigPath, 'utf8') : '';
    const tomlEnabled = readTomlPluginEnabled(cfg, pluginId);
    if (listRes.status === 0 && listRes.stdout.trim()) {
      const parsed = JSON.parse(listRes.stdout);
      const items = Array.isArray(parsed) ? parsed : (parsed.installed || parsed.plugins || parsed.items || []);
      const found = items.find((p) => p.id === pluginId || p.pluginId === pluginId);
      if (!found) {
        throw new Error(`Plugin ${pluginId} was not reported by codex plugin list after installation.`);
      }
      if (found.version && found.version !== pluginVersion) {
        throw new Error(`Plugin ${pluginId} version mismatch: expected ${pluginVersion}, got ${found.version}.`);
      }
      if (found.enabled === false) {
        throw new Error(`Plugin ${pluginId} is installed but disabled in Codex configuration.`);
      }
      if (found.enabled === true) {
        verifiedEnabled = true;
      } else if (tomlEnabled !== null) {
        verifiedEnabled = tomlEnabled;
      } else {
        verifiedEnabled = 'unknown';
      }
    } else {
      verifiedEnabled = tomlEnabled === null ? 'unknown' : tomlEnabled;
    }
  } else {
    await mkdir(cacheRoot, { recursive: true });
    run('rsync', ['-a', '--delete', `${stagedPluginRoot}/`, `${cacheRoot}/`], repoRoot);
    await ensureConfigEnabled();
    const cfg = existsSync(codexConfigPath) ? await readFile(codexConfigPath, 'utf8') : '';
    const tomlEnabled = readTomlPluginEnabled(cfg, pluginId);
    verifiedEnabled = tomlEnabled === null ? 'unknown' : tomlEnabled;
  }

  const missingInstalled = requiredFiles.filter((rel) => !existsSync(path.join(installedPath, rel)));
  if (missingInstalled.length > 0) {
    throw new Error(`Installed plugin at ${installedPath} is incomplete. Missing: ${missingInstalled.join(', ')}`);
  }
  const installedManifest = JSON.parse(readFileSync(path.join(installedPath, '.codex-plugin', 'plugin.json'), 'utf8'));
  if (installedManifest.name !== pluginName || installedManifest.version !== pluginVersion) {
    throw new Error(`Installed manifest mismatch at ${installedPath}: expected ${pluginName}@${pluginVersion}, got ${installedManifest.name}@${installedManifest.version}`);
  }
  const installedLauncherCheck = spawnSync(
    path.join(installedPath, 'bin', 'caliper-mcp-launcher'),
    ['--stdio'],
    { input: mcpPayload, encoding: 'utf8', timeout: 10000 },
  );
  if (installedLauncherCheck.status !== 0) {
    throw new Error(`Installed caliper-mcp-launcher handshake failed at ${installedPath}: ${(installedLauncherCheck.stderr || installedLauncherCheck.stdout || '').trim()}`);
  }
  verifiedVersion = true;

  const ok = verifiedVersion === true && verifiedEnabled === true;
  console.log(JSON.stringify({
    ok,
    pluginId,
    version: pluginVersion,
    binaryVersion: verCheck.stdout.trim(),
    method,
    codexBin,
    marketplaceRoot,
    installedPath,
    verifiedEnabled,
    verifiedVersion,
    restartNote: 'Restart or reload Codex Desktop if the new plugin does not appear immediately.',
  }, null, 2));
  if (!ok) {
    throw new Error(`Could not confirm ${pluginId} is enabled (verifiedEnabled=${String(verifiedEnabled)}, verifiedVersion=${String(verifiedVersion)}).`);
  }

  function findCodexBinary() {
    const candidates = [
      process.env.CALIPER_CODEX_BIN,
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex',
      path.join(home, '.local', 'bin', 'codex'),
      'codex',
    ].filter(Boolean);
    for (const c of new Set(candidates)) {
      if (path.isAbsolute(c) && !existsSync(c)) continue;
      const res = spawnSync(c, ['--version'], { encoding: 'utf8' });
      if (res.status === 0) return c;
    }
    return null;
  }

  function run(cmd, args, cwd) {
    const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed with exit ${res.status}`);
  }

  function runCodexJson(cmd, args) {
    const res = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8', timeout: 20000 });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`codex ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
    }
    return JSON.parse(res.stdout);
  }

  async function ensureConfigEnabled() {
    await mkdir(path.dirname(codexConfigPath), { recursive: true });
    const existing = existsSync(codexConfigPath) ? await readFile(codexConfigPath, 'utf8') : '';
    const updated = upsertTomlPluginEnabled(existing, pluginId);
    if (updated !== existing) {
      await writeFile(codexConfigPath, updated);
    }
  }
}

function decodeTomlEscape(src, pos) {
  const ch = src[pos];
  switch (ch) {
    case '"': return { ch: '"', next: pos + 1 };
    case '\\': return { ch: '\\', next: pos + 1 };
    case 'b': return { ch: '\b', next: pos + 1 };
    case 'f': return { ch: '\f', next: pos + 1 };
    case 'n': return { ch: '\n', next: pos + 1 };
    case 'r': return { ch: '\r', next: pos + 1 };
    case 't': return { ch: '\t', next: pos + 1 };
    case 'u': {
      const hex = src.slice(pos + 1, pos + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { ch: String.fromCodePoint(parseInt(hex, 16)), next: pos + 5 };
      }
      throw new Error('Invalid TOML \\u escape sequence.');
    }
    case 'U': {
      const hex = src.slice(pos + 1, pos + 9);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        return { ch: String.fromCodePoint(parseInt(hex, 16)), next: pos + 9 };
      }
      throw new Error('Invalid TOML \\U escape sequence.');
    }
    default:
      throw new Error(`Invalid TOML escape sequence: \\${ch ?? ''}`);
  }
}

function tokenizeToml(src) {
  const tokens = [];
  let i = 0;
  let line = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      tokens.push({ type: 'nl', value: '\n', start: i, end: i + 1, line });
      line++; i++; continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'nl', value: '\n', start: i, end: i + 1, line });
      line++; i++; continue;
    }
    if (ch === '#') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (src.startsWith('"""', i)) {
      const start = i, startLine = line;
      i += 3;
      if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; }
      else if (src[i] === '\n') { i++; line++; }
      let out = '';
      let closed = false;
      while (i < n) {
        if (src[i] === '\\') {
          let j = i + 1;
          while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
          if (src[j] === '\r' || src[j] === '\n') {
            while (j < n && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r' || src[j] === '\n')) {
              if (src[j] === '\n') line++;
              j++;
            }
            i = j;
            continue;
          }
          const esc = decodeTomlEscape(src, i + 1);
          out += esc.ch;
          i = esc.next;
          continue;
        }
        if (src[i] === '"') {
          let run = 0;
          while (i + run < n && src[i + run] === '"') run++;
          if (run < 3) {
            out += '"'.repeat(run);
            i += run;
            continue;
          }
          if (run <= 5) {
            out += '"'.repeat(run - 3);
            i += run;
            closed = true;
            break;
          }
          throw new Error('Invalid quote run inside TOML multiline basic string.');
        }
        if (src[i] === '\n') line++;
        out += src[i++];
      }
      if (!closed) throw new Error('Unterminated TOML multiline basic string.');
      tokens.push({ type: 'string', value: out, start, end: i, line: startLine, endLine: line });
      continue;
    }
    if (src.startsWith("'''", i)) {
      const start = i, startLine = line;
      i += 3;
      if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; }
      else if (src[i] === '\n') { i++; line++; }
      let out = '';
      let closed = false;
      while (i < n) {
        if (src[i] === "'") {
          let run = 0;
          while (i + run < n && src[i + run] === "'") run++;
          if (run < 3) {
            out += "'".repeat(run);
            i += run;
            continue;
          }
          if (run <= 5) {
            out += "'".repeat(run - 3);
            i += run;
            closed = true;
            break;
          }
          throw new Error('Invalid quote run inside TOML multiline literal string.');
        }
        if (src[i] === '\n') line++;
        out += src[i++];
      }
      if (!closed) throw new Error('Unterminated TOML multiline literal string.');
      tokens.push({ type: 'string', value: out, start, end: i, line: startLine, endLine: line });
      continue;
    }
    if (ch === '"') {
      const start = i, startLine = line;
      i++;
      let out = '';
      let closed = false;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') {
        if (src[i] === '\\') {
          const esc = decodeTomlEscape(src, i + 1);
          out += esc.ch;
          i = esc.next;
          continue;
        }
        if (src[i] === '"') { i++; closed = true; break; }
        out += src[i++];
      }
      if (!closed) throw new Error('Unterminated TOML basic string.');
      tokens.push({ type: 'string', value: out, start, end: i, line: startLine, endLine: line });
      continue;
    }
    if (ch === "'") {
      const start = i, startLine = line;
      i++;
      let out = '';
      let closed = false;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') {
        if (src[i] === "'") { i++; closed = true; break; }
        out += src[i++];
      }
      if (!closed) throw new Error('Unterminated TOML literal string.');
      tokens.push({ type: 'string', value: out, start, end: i, line: startLine, endLine: line });
      continue;
    }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === '=' || ch === '.' || ch === ',') {
      tokens.push({ type: ch, value: ch, start: i, end: i + 1, line });
      i++; continue;
    }
    const start = i;
    while (i < n && !/[\s#\[\]\{\}=.,"\']/.test(src[i])) i++;
    tokens.push({ type: 'bare', value: src.slice(start, i), start, end: i, line });
  }
  return tokens;
}

function parseTomlDocument(tomlText) {
  const tokens = tokenizeToml(tomlText);
  const lines = tomlText.split(/\r?\n/);
  let pos = 0;
  let currentTable = [];
  const rootNode = { kind: 'root', children: new Map() };
  let currentNode = rootNode;
  const tables = [];
  const assignments = [];
  const inlineTables = [];

  const peek = (offset = 0) => tokens[pos + offset];
  const skipNewlines = () => { while (pos < tokens.length && tokens[pos].type === 'nl') pos++; };

  const openTableNode = (pathParts, isArray, headerLine) => {
    let node = rootNode;
    for (let idx = 0; idx < pathParts.length - 1; idx++) {
      const seg = pathParts[idx];
      let child = node.children.get(seg);
      if (!child) {
        child = { kind: 'implicit', children: new Map() };
        node.children.set(seg, child);
      } else if (child.kind === 'inline' || child.kind === 'value') {
        throw new Error(`Cannot define table under sealed inline table or value at line ${headerLine + 1}.`);
      } else if (child.kind === 'array_table') {
        child = child.items[child.items.length - 1];
      }
      node = child;
    }
    const last = pathParts[pathParts.length - 1];
    let target = node.children.get(last);
    if (isArray) {
      if (!target) {
        target = { kind: 'array_table', items: [], children: new Map() };
        node.children.set(last, target);
      } else if (target.kind !== 'array_table') {
        throw new Error(`Cannot redefine key as array of tables at line ${headerLine + 1}.`);
      }
      const elem = { kind: 'explicit', children: new Map(), inArrayTable: true };
      target.items.push(elem);
      return elem;
    }
    if (!target) {
      target = { kind: 'explicit', children: new Map(), inArrayTable: Boolean(node.inArrayTable) };
      node.children.set(last, target);
      return target;
    }
    if (target.kind === 'implicit') {
      target.kind = 'explicit';
      return target;
    }
    throw new Error(`Duplicate or invalid TOML table header at line ${headerLine + 1}.`);
  };

  const bindAssignmentTarget = (containerNode, keyPath, assignLine, enclosingInline = null) => {
    let node = containerNode;
    for (let idx = 0; idx < keyPath.length - 1; idx++) {
      const seg = keyPath[idx];
      let child = node.children.get(seg);
      if (!child) {
        child = {
          kind: 'dotted',
          children: new Map(),
          definedInTable: [...currentTable],
          lastLine: assignLine,
          inArrayTable: Boolean(node.inArrayTable),
          inInline: enclosingInline,
        };
        node.children.set(seg, child);
      } else if (child.kind === 'dotted') {
        child.lastLine = Math.max(child.lastLine ?? assignLine, assignLine);
      } else {
        throw new Error(`Cannot add dotted key to existing ${child.kind} table or value at line ${assignLine + 1}.`);
      }
      node = child;
    }
    const leafKey = keyPath[keyPath.length - 1];
    if (node.children.has(leafKey)) {
      throw new Error(`Duplicate TOML key "${leafKey}" at line ${assignLine + 1}.`);
    }
    return { parent: node, leafKey };
  };

  const parseKeyPath = () => {
    const parts = [];
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === 'bare' || tok.type === 'string') {
        parts.push(tok.value);
        pos++;
      } else {
        throw new Error(`Unexpected TOML key token at line ${tok.line + 1}.`);
      }
      if (pos < tokens.length && tokens[pos].type === '.') {
        pos++;
        continue;
      }
      break;
    }
    if (parts.length === 0) throw new Error('Empty TOML key path.');
    return parts;
  };

  const parseValue = (fullPath, inArrayTable) => {
    const tok = peek();
    if (!tok || tok.type === 'nl') throw new Error('Missing TOML value.');
    if (tok.type === '[') {
      const start = tok.start;
      pos++;
      skipNewlines();
      while (pos < tokens.length && tokens[pos].type !== ']') {
        parseValue([...fullPath, '[]'], true);
        skipNewlines();
        if (pos < tokens.length && tokens[pos].type === ',') {
          pos++;
          skipNewlines();
        } else {
          break;
        }
      }
      if (pos >= tokens.length || tokens[pos].type !== ']') throw new Error('Unterminated TOML array.');
      const end = tokens[pos].end;
      pos++;
      return { kind: 'array', start, end, endLine: tokens[pos - 1].line };
    }
    if (tok.type === '{') {
      const openTok = tok;
      pos++;
      const inlineNode = { kind: 'inline', children: new Map(), inArrayTable };
      const entries = [];
      const inlineInfo = { fullPath, openOffset: openTok.start, closeOffset: openTok.start, hasEntries: false };
      skipNewlines();
      while (pos < tokens.length && tokens[pos].type !== '}') {
        const entryLine = tokens[pos].line;
        const kPath = parseKeyPath();
        if (pos >= tokens.length || tokens[pos].type !== '=') throw new Error('Expected = in TOML inline table.');
        pos++;
        const entryFullPath = [...fullPath, ...kPath];
        const bound = bindAssignmentTarget(inlineNode, kPath, entryLine, inlineInfo);
        const val = parseValue(entryFullPath, inArrayTable);
        bound.parent.children.set(bound.leafKey, val.node ?? { kind: 'value', children: new Map(), assignment: val });
        entries.push({ fullPath: entryFullPath, ...val });
        if (!inArrayTable) {
          assignments.push({ fullPath: entryFullPath, ...val });
        }
        skipNewlines();
        if (pos < tokens.length && tokens[pos].type === ',') {
          pos++;
          skipNewlines();
        } else {
          break;
        }
      }
      if (pos >= tokens.length || tokens[pos].type !== '}') throw new Error('Unterminated TOML inline table.');
      const closeTok = tokens[pos];
      pos++;
      inlineInfo.closeOffset = closeTok.start;
      inlineInfo.hasEntries = entries.length > 0;
      inlineNode.inline = inlineInfo;
      if (!inArrayTable) {
        inlineTables.push(inlineInfo);
      }
      return { kind: 'inline_table', start: openTok.start, end: closeTok.end, endLine: closeTok.line, node: inlineNode };
    }
    if (tok.type === 'string') {
      pos++;
      return { kind: 'string', value: tok.value, start: tok.start, end: tok.end, endLine: tok.endLine ?? tok.line };
    }
    if (tok.type === 'bare') {
      const start = tok.start;
      let end = tok.end;
      const firstVal = tok.value;
      pos++;
      if ((firstVal === 'true' || firstVal === 'false') && tokens[pos]?.type !== '.') {
        return { kind: 'bool', boolVal: firstVal === 'true', start, end, endLine: tok.line };
      }
      while (pos < tokens.length && (tokens[pos].type === 'bare' || tokens[pos].type === '.')) {
        end = tokens[pos].end;
        pos++;
      }
      return { kind: 'scalar', value: firstVal, start, end, endLine: tokens[pos - 1].line };
    }
    throw new Error(`Unexpected TOML value token at line ${tok.line + 1}.`);
  };

  const closePreviousTable = (nextHeaderLine) => {
    if (tables.length > 0) {
      tables[tables.length - 1].endLine = nextHeaderLine;
    }
  };

  while (pos < tokens.length) {
    skipNewlines();
    if (pos >= tokens.length) break;
    const tok = tokens[pos];
    if (tok.type === '[') {
      const headerLine = tok.line;
      closePreviousTable(headerLine);
      if (peek(1)?.type === '[') {
        pos += 2;
        const pathParts = parseKeyPath();
        if (peek()?.type !== ']' || peek(1)?.type !== ']') throw new Error(`Expected ]] at line ${headerLine + 1}.`);
        pos += 2;
        const rec = { path: pathParts, isArray: true, startLine: headerLine, endLine: lines.length };
        currentTable = pathParts;
        currentNode = openTableNode(pathParts, true, headerLine);
        currentNode.table = rec;
        tables.push(rec);
      } else {
        pos += 1;
        const pathParts = parseKeyPath();
        if (peek()?.type !== ']') throw new Error(`Expected ] at line ${headerLine + 1}.`);
        pos += 1;
        const rec = { path: pathParts, isArray: false, startLine: headerLine, endLine: lines.length };
        currentTable = pathParts;
        currentNode = openTableNode(pathParts, false, headerLine);
        currentNode.table = rec;
        tables.push(rec);
      }
      if (pos < tokens.length && tokens[pos].type !== 'nl') {
        throw new Error(`Unexpected trailing tokens on TOML header line ${headerLine + 1}.`);
      }
      continue;
    }
    const keyPath = parseKeyPath();
    if (pos >= tokens.length || tokens[pos].type !== '=') {
      throw new Error(`Expected = after TOML key at line ${tok.line + 1}.`);
    }
    pos++;
    const fullPath = [...currentTable, ...keyPath];
    const inArrayTable = Boolean(currentNode.inArrayTable);
    const bound = bindAssignmentTarget(currentNode, keyPath, tok.line);
    const val = parseValue(fullPath, inArrayTable);
    const rec = { fullPath, line: tok.line, endLine: val.endLine ?? tok.line, ...val };
    bound.parent.children.set(bound.leafKey, val.node ?? { kind: 'value', children: new Map(), assignment: rec });
    if (!inArrayTable) {
      assignments.push(rec);
    }
    if (pos < tokens.length && tokens[pos].type !== 'nl') {
      throw new Error(`Unexpected trailing tokens after TOML value at line ${tok.line + 1}.`);
    }
  }

  return { lines, rootNode, tables, assignments, inlineTables };
}

function pathEquals(a, b) {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function lookupTomlNode(rootNode, pathParts) {
  let node = rootNode;
  for (const seg of pathParts) {
    if (!node || !node.children) return null;
    node = node.children.get(seg) ?? null;
  }
  return node;
}

export function readTomlPluginEnabled(tomlText, targetPluginId) {
  const doc = parseTomlDocument(tomlText);
  const target = ['plugins', targetPluginId, 'enabled'];
  let found = null;
  for (const a of doc.assignments) {
    if (pathEquals(a.fullPath, target)) {
      found = a.kind === 'bool' ? a.boolVal : null;
    }
  }
  return found;
}

export function upsertTomlPluginEnabled(tomlText, targetPluginId) {
  const doc = parseTomlDocument(tomlText);
  const enabledPath = ['plugins', targetPluginId, 'enabled'];
  const pluginPath = ['plugins', targetPluginId];
  const eol = tomlText.includes('\r\n') ? '\r\n' : '\n';
  const verify = (updated, context) => {
    parseTomlDocument(updated);
    if (readTomlPluginEnabled(updated, targetPluginId) !== true) {
      throw new Error(`Failed to verify enabled state for ${targetPluginId} after ${context}.`);
    }
    return updated;
  };

  let existingEnabled = null;
  for (const a of doc.assignments) {
    if (pathEquals(a.fullPath, enabledPath)) existingEnabled = a;
  }
  if (existingEnabled) {
    if (existingEnabled.kind === 'bool' && existingEnabled.boolVal === true) return tomlText;
    const updated = `${tomlText.slice(0, existingEnabled.start)}true${tomlText.slice(existingEnabled.end)}`;
    return verify(updated, 'TOML value update');
  }

  const pluginsNode = lookupTomlNode(doc.rootNode, ['plugins']);
  const pluginNode = lookupTomlNode(doc.rootNode, pluginPath);

  if (pluginNode) {
    if (pluginNode.kind === 'inline' && pluginNode.inline) {
      const insertion = pluginNode.inline.hasEntries ? ', enabled = true' : ' enabled = true ';
      const updated = `${tomlText.slice(0, pluginNode.inline.closeOffset)}${insertion}${tomlText.slice(pluginNode.inline.closeOffset)}`;
      return verify(updated, 'plugin inline table update');
    }
    if (pluginNode.kind === 'explicit' && pluginNode.table) {
      const out = [...doc.lines];
      let insertAt = pluginNode.table.endLine;
      while (insertAt > pluginNode.table.startLine + 1 && out[insertAt - 1].trim() === '') {
        insertAt--;
      }
      out.splice(insertAt, 0, 'enabled = true');
      return verify(out.join(eol), 'plugin table update');
    }
    if (pluginNode.kind === 'dotted') {
      if (pluginNode.inInline) {
        const entry = `${JSON.stringify(targetPluginId)}.enabled = true`;
        const insertion = pluginNode.inInline.hasEntries ? `, ${entry}` : ` ${entry} `;
        const updated = `${tomlText.slice(0, pluginNode.inInline.closeOffset)}${insertion}${tomlText.slice(pluginNode.inInline.closeOffset)}`;
        return verify(updated, 'inline dotted plugin key update');
      }
      const out = [...doc.lines];
      let insertLine = (pluginNode.lastLine ?? 0) + 1;
      for (const a of doc.assignments) {
        if (a.fullPath.length >= 2 && a.fullPath[0] === 'plugins' && a.fullPath[1] === targetPluginId) {
          insertLine = Math.max(insertLine, (a.endLine ?? a.line ?? 0) + 1);
        }
      }
      const scope = pluginNode.definedInTable || [];
      if (pathEquals(scope, ['plugins'])) {
        out.splice(insertLine, 0, `${JSON.stringify(targetPluginId)}.enabled = true`);
        return verify(out.join(eol), 'dotted plugin key update');
      }
      if (scope.length === 0) {
        out.splice(insertLine, 0, `plugins.${JSON.stringify(targetPluginId)}.enabled = true`);
        return verify(out.join(eol), 'root dotted plugin key update');
      }
      throw new Error(`Unsupported TOML dotted scope for ${targetPluginId}.`);
    }
    if (pluginNode.kind !== 'implicit') {
      throw new Error(`Unsupported TOML entry type "${pluginNode.kind}" for ${targetPluginId}.`);
    }
  }

  if (pluginsNode) {
    if (pluginsNode.kind === 'inline' && pluginsNode.inline) {
      const entry = `${JSON.stringify(targetPluginId)} = { enabled = true }`;
      const insertion = pluginsNode.inline.hasEntries ? `, ${entry}` : ` ${entry} `;
      const updated = `${tomlText.slice(0, pluginsNode.inline.closeOffset)}${insertion}${tomlText.slice(pluginsNode.inline.closeOffset)}`;
      return verify(updated, 'plugins inline table update');
    }
    if (pluginsNode.kind === 'dotted' && !pluginNode) {
      const out = [...doc.lines];
      let insertLine = (pluginsNode.lastLine ?? 0) + 1;
      for (const a of doc.assignments) {
        if (a.fullPath.length >= 1 && a.fullPath[0] === 'plugins') {
          insertLine = Math.max(insertLine, (a.endLine ?? a.line ?? 0) + 1);
        }
      }
      if (pathEquals(pluginsNode.definedInTable || [], [])) {
        out.splice(insertLine, 0, `plugins.${JSON.stringify(targetPluginId)}.enabled = true`);
        return verify(out.join(eol), 'root dotted plugins update');
      }
      throw new Error(`Unsupported TOML dotted scope for plugins table.`);
    }
    if (pluginsNode.kind !== 'explicit' && pluginsNode.kind !== 'implicit') {
      throw new Error(`Unsupported TOML type "${pluginsNode.kind}" for plugins table.`);
    }
  }

  const prefix = tomlText.trimEnd();
  const header = `[plugins.${JSON.stringify(targetPluginId)}]`;
  const updated = prefix ? `${prefix}${eol}${eol}${header}${eol}enabled = true${eol}` : `${header}${eol}enabled = true${eol}`;
  return verify(updated, 'section append');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
