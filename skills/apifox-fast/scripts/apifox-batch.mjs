#!/usr/bin/env node
/**
 * Apifox CLI batch accelerator for ai-apifox-sync.
 *
 * Capabilities:
 * - Windows physical-NIC direct reverse proxy (IP_UNICAST_IF + DoH) bypassing TUN/Fake-IP
 * - Node 22 V8 compile cache (NODE_COMPILE_CACHE) for apifox-cli's 21MB bundle
 * - Single-call batch snapshot / baseline / read-back via `apifox export --format apifox`
 * - CLI-version-cached JSON Schema compilation + in-process Ajv batch validation
 * - Dependency-ordered (waves) concurrent writes with strict cli-sync failure/unknown semantics
 *
 * Security: never reads, prints, or stores Apifox API tokens.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const CACHE_ROOT = path.join(os.homedir(), '.apifox', 'batch-cache');
const COMPILE_CACHE_DIR = path.join(CACHE_ROOT, 'node-compile-cache');
const SCHEMA_CACHE_ROOT = path.join(CACHE_ROOT, 'schemas');
const PROXY_SRC = path.join(__dirname, 'direct-proxy.go');

const DEFAULT_CONCURRENCY = 5;
const MAX_CONCURRENCY = 8;
const DEFAULT_READ_TIMEOUT_MS = 15000;
const DEFAULT_WRITE_TIMEOUT_MS = 30000;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalize(value[k]);
  }
  return out;
}

function canonicalDigest(obj) {
  return sha256Text(JSON.stringify(canonicalize(obj)));
}

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      args.push(tok);
    }
  }
  return { cmd: args[0] || 'help', rest: args.slice(1), flags };
}

function resolveApifoxCli() {
  const candidates = [];
  if (process.env.APIFOX_CLI_JS) candidates.push(process.env.APIFOX_CLI_JS);

  // Locate via node executable directory (nvm / standard Windows installs)
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, 'node_modules', 'apifox-cli', 'bin', 'cli.js'));
  candidates.push(path.join(nodeDir, '..', 'lib', 'node_modules', 'apifox-cli', 'bin', 'cli.js'));

  // Locate via `where apifox.cmd` / `which apifox`
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const target = process.platform === 'win32' ? 'apifox.cmd' : 'apifox';
    const found = execFileSync(cmd, [target], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const f of found) {
      const dir = path.dirname(f);
      candidates.push(path.join(dir, 'node_modules', 'apifox-cli', 'bin', 'cli.js'));
      candidates.push(path.join(dir, '..', 'lib', 'node_modules', 'apifox-cli', 'bin', 'cli.js'));
    }
  } catch {}

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      const pkgRoot = path.resolve(path.dirname(c), '..');
      let version = 'unknown';
      try {
        version = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version || 'unknown';
      } catch {}
      return { cliJs: c, pkgRoot, version };
    }
  }
  throw new Error('Cannot locate apifox-cli (set APIFOX_CLI_JS or install apifox-cli globally)');
}

function ensureDirectProxyBinary() {
  if (process.platform !== 'win32') {
    return { available: false, reason: 'non-windows' };
  }
  if (!fs.existsSync(PROXY_SRC)) {
    return { available: false, reason: 'missing direct-proxy.go' };
  }
  ensureDir(CACHE_ROOT);
  const srcHash = sha256File(PROXY_SRC).slice(0, 12);
  const binPath = path.join(CACHE_ROOT, `direct-proxy-${srcHash}.exe`);
  if (fs.existsSync(binPath)) {
    return { available: true, binPath, compiledNow: false };
  }
  try {
    execFileSync('go', ['build', '-o', binPath, PROXY_SRC], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return { available: true, binPath, compiledNow: true };
  } catch (err) {
    return { available: false, reason: `go build failed: ${err.message}` };
  }
}

async function startDirectProxy({ enabled = true, ifindex = '', listen = '127.0.0.1:0', target = 'https://api.apifox.com', verbose = false, watchStdin = true } = {}) {
  if (!enabled) {
    return { active: false, reason: 'disabled-by-flag', apiBaseUrl: null, stop: () => {} };
  }
  const bin = ensureDirectProxyBinary();
  if (!bin.available) {
    return { active: false, reason: bin.reason, apiBaseUrl: null, stop: () => {} };
  }
  const args = ['-listen', listen, '-target', target];
  if (ifindex) args.push('-ifindex', String(ifindex));
  if (watchStdin) args.push('-watch-stdin');
  if (verbose) args.push('-verbose');

  const child = spawn(bin.binPath, args, {
    stdio: ['pipe', 'pipe', verbose ? 'inherit' : 'pipe'],
  });

  const stderrChunks = [];
  if (!verbose && child.stderr) {
    child.stderr.on('data', d => stderrChunks.push(d.toString()));
  }

  const info = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('direct-proxy startup timeout'));
    }, 10000);

    child.stdout.on('data', d => {
      buf += d.toString();
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, idx).trim()));
        } catch (e) {
          reject(new Error(`invalid direct-proxy ready output: ${buf.slice(0, idx)}`));
        }
      }
    });
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`direct-proxy exited early (code=${code}): ${stderrChunks.join('')}`));
    });
  });

  const stop = () => {
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {}
    try {
      if (!child.killed) child.kill();
    } catch {}
  };
  process.once('exit', stop);

  return {
    active: true,
    compiledNow: bin.compiledNow,
    ...info,
    stop,
  };
}

function runApifoxCli(cliInfo, args, { apiBaseUrl = null, timeoutMs = DEFAULT_READ_TIMEOUT_MS } = {}) {
  ensureDir(COMPILE_CACHE_DIR);
  const fullArgs = [cliInfo.cliJs, ...args];
  if (apiBaseUrl) {
    fullArgs.push('--api-base-url', apiBaseUrl);
  }
  const env = {
    ...process.env,
    NODE_COMPILE_CACHE: COMPILE_CACHE_DIR,
  };
  return new Promise(resolve => {
    const t0 = Date.now();
    execFile(
      process.execPath,
      fullArgs,
      { encoding: 'utf8', env, maxBuffer: 100 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        const ms = Date.now() - t0;
        const timedOut = Boolean(err && (err.killed || err.signal === 'SIGTERM' || /ETIMEDOUT/i.test(err.code || '')));
        let parsed = null;
        try {
          parsed = JSON.parse(stdout);
        } catch {}
        resolve({
          ok: !err && (!parsed || parsed.success !== false),
          timedOut,
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          ms,
          stdout,
          stderr,
          parsed,
          error: err ? err.message : null,
        });
      }
    );
  });
}

async function runReadWithRetry(cliInfo, args, opts) {
  const first = await runApifoxCli(cliInfo, args, opts);
  if (first.ok) return { ...first, attempts: 1 };
  if (first.timedOut || /502|ECONNRESET|ETIMEDOUT|socket hang up/i.test(`${first.stdout} ${first.stderr} ${first.error || ''}`)) {
    const second = await runApifoxCli(cliInfo, args, opts);
    return { ...second, attempts: 2 };
  }
  return { ...first, attempts: 1 };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (idx < items.length) {
        const cur = idx++;
        results[cur] = await fn(items[cur], cur);
      }
    })
  );
  return results;
}

function normalizePath(p) {
  if (!p) return '';
  let s = String(p).trim();
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function endpointContractDigest(node, folderId) {
  const api = node.api || {};
  return canonicalDigest({
    name: node.name || api.name || '',
    method: String(api.method || '').toUpperCase(),
    path: normalizePath(api.path || ''),
    folderId: folderId ?? api.folderId ?? null,
    moduleId: api.moduleId ?? null,
    status: api.status || '',
    description: api.description || '',
    tags: api.tags || [],
    parameters: api.parameters || {},
    requestBody: api.requestBody || {},
    responses: api.responses || [],
    auth: api.auth || {},
    securityScheme: api.securityScheme || {},
    commonParameters: api.commonParameters || {},
  });
}

function schemaContractDigest(node, folderId) {
  const sc = node.schema || {};
  return canonicalDigest({
    name: node.name || sc.name || '',
    folderId: folderId ?? sc.folderId ?? null,
    description: sc.description || '',
    jsonSchema: sc.jsonSchema || {},
  });
}

function indexApifoxExport(exp) {
  const endpointFolders = [];
  const schemaFolders = [];
  const endpoints = [];
  const schemas = [];
  const modules = [];

  function walkApis(nodes, parentId, trail, moduleId) {
    for (const n of nodes || []) {
      if (n.api) {
        const method = String(n.api.method || '').toUpperCase();
        const normPath = normalizePath(n.api.path || '');
        const folderPath = trail.join('/');
        endpoints.push({
          id: String(n.api.id),
          name: n.name || '',
          method,
          path: normPath,
          normalizedKey: `${method} ${normPath}`,
          folderId: parentId != null ? String(parentId) : null,
          folderPath,
          moduleId: n.api.moduleId != null ? String(n.api.moduleId) : (moduleId != null ? String(moduleId) : null),
          status: n.api.status || '',
          tags: n.api.tags || [],
          contractDigest: endpointContractDigest(n, parentId),
          _rawNode: n,
        });
      } else {
        const fid = n.id != null ? String(n.id) : null;
        const nextTrail = [...trail, n.name || ''];
        const curModId = n.moduleId != null ? String(n.moduleId) : moduleId;
        endpointFolders.push({
          id: fid,
          name: n.name || '',
          path: nextTrail.join('/'),
          parentId: parentId != null ? String(parentId) : null,
          moduleId: curModId,
        });
        if (n.items) walkApis(n.items, fid, nextTrail, curModId);
      }
    }
  }

  function walkSchemas(nodes, parentId, trail, moduleId) {
    for (const n of nodes || []) {
      if (n.schema) {
        const folderPath = trail.join('/');
        schemas.push({
          id: String(n.schema.id ?? n.id ?? ''),
          name: n.name || n.schema.name || '',
          folderId: parentId != null ? String(parentId) : null,
          folderPath,
          moduleId: n.schema.moduleId != null ? String(n.schema.moduleId) : (moduleId != null ? String(moduleId) : null),
          contractDigest: schemaContractDigest(n, parentId),
          _rawNode: n,
        });
      } else {
        const fid = n.id != null ? String(n.id) : null;
        const nextTrail = [...trail, n.name || ''];
        const curModId = n.moduleId != null ? String(n.moduleId) : moduleId;
        schemaFolders.push({
          id: fid,
          name: n.name || '',
          path: nextTrail.join('/'),
          parentId: parentId != null ? String(parentId) : null,
          moduleId: curModId,
        });
        if (n.items) walkSchemas(n.items, fid, nextTrail, curModId);
      }
    }
  }

  for (const root of exp.apiCollection || []) {
    const modId = root.moduleId != null ? String(root.moduleId) : (root.id != null ? String(root.id) : null);
    modules.push({ name: root.name || '', rootFolderId: root.id != null ? String(root.id) : null, moduleId: modId });
    walkApis(root.items || [], root.id ?? null, [root.name || ''], modId);
  }
  for (const root of exp.schemaCollection || []) {
    const modId = root.moduleId != null ? String(root.moduleId) : (root.id != null ? String(root.id) : null);
    walkSchemas(root.items || [], root.id ?? null, [root.name || ''], modId);
  }

  return { modules, endpointFolders, schemaFolders, endpoints, schemas };
}

function stripRaw(indexObj) {
  return {
    modules: indexObj.modules,
    endpointFolders: indexObj.endpointFolders,
    schemaFolders: indexObj.schemaFolders,
    endpoints: indexObj.endpoints.map(({ _rawNode, ...rest }) => rest),
    schemas: indexObj.schemas.map(({ _rawNode, ...rest }) => rest),
  };
}

function convert2020ToDraft7(node) {
  if (Array.isArray(node)) return node.map(convert2020ToDraft7);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema') continue;
    if (k === '$defs') {
      out.definitions = convert2020ToDraft7(v);
      continue;
    }
    if (k === '$ref' && typeof v === 'string' && v.startsWith('#/$defs/')) {
      out.$ref = '#/definitions/' + v.slice('#/$defs/'.length);
      continue;
    }
    out[k] = convert2020ToDraft7(v);
  }
  return out;
}

async function getCachedCliSchema(cliInfo, schemaKey, { refresh = false } = {}) {
  const dir = path.join(SCHEMA_CACHE_ROOT, cliInfo.version);
  ensureDir(dir);
  const cacheFile = path.join(dir, `${schemaKey}.json`);
  if (!refresh && fs.existsSync(cacheFile)) {
    return { schema: JSON.parse(fs.readFileSync(cacheFile, 'utf8')), fromCache: true };
  }
  const res = await runApifoxCli(cliInfo, ['cli-schema', 'get', schemaKey], { timeoutMs: 15000 });
  if (!res.ok || !res.parsed) {
    throw new Error(`cli-schema get ${schemaKey} failed: ${res.stderr || res.stdout}`);
  }
  const rawSchema = res.parsed.data?.schema || res.parsed.schema || res.parsed.data;
  fs.writeFileSync(cacheFile, JSON.stringify(rawSchema, null, 2), 'utf8');
  return { schema: rawSchema, fromCache: false };
}

async function validateItems(cliInfo, items, { refreshSchemas = false, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const t0 = Date.now();
  let Ajv = null;
  try {
    Ajv = require(path.join(cliInfo.pkgRoot, 'node_modules', 'ajv'));
  } catch {}

  const validators = new Map();
  const fallbackItems = [];
  const results = new Array(items.length);

  if (Ajv) {
    const keys = [...new Set(items.map(i => i.schemaKey))];
    for (const key of keys) {
      try {
        const { schema } = await getCachedCliSchema(cliInfo, key, { refresh: refreshSchemas });
        const ajv = new Ajv({ allErrors: true, schemaId: 'auto', unknownFormats: 'ignore' });
        validators.set(key, ajv.compile(convert2020ToDraft7(schema)));
      } catch (err) {
        validators.set(key, { compileError: err.message });
      }
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const fn = validators.get(item.schemaKey);
    if (typeof fn === 'function') {
      try {
        const data = item.payloadObj ?? JSON.parse(fs.readFileSync(item.payloadFile, 'utf8'));
        const valid = fn(data);
        results[i] = {
          opId: item.opId || `item-${i}`,
          schemaKey: item.schemaKey,
          payloadFile: item.payloadFile,
          valid: Boolean(valid),
          errors: valid ? [] : (fn.errors || []),
          engine: 'ajv-in-process',
        };
      } catch (err) {
        results[i] = {
          opId: item.opId || `item-${i}`,
          schemaKey: item.schemaKey,
          payloadFile: item.payloadFile,
          valid: false,
          errors: [{ message: err.message }],
          engine: 'ajv-in-process',
        };
      }
    } else {
      fallbackItems.push({ index: i, item });
    }
  }

  if (fallbackItems.length > 0) {
    await runPool(fallbackItems, concurrency, async ({ index, item }) => {
      const res = await runApifoxCli(cliInfo, ['cli-schema', 'validate', item.schemaKey, '--file', item.payloadFile], {
        timeoutMs: 15000,
      });
      results[index] = {
        opId: item.opId || `item-${index}`,
        schemaKey: item.schemaKey,
        payloadFile: item.payloadFile,
        valid: res.ok,
        errors: res.ok ? [] : [{ message: (res.stdout || res.stderr || res.error || '').trim().slice(0, 500) }],
        engine: 'cli-fallback',
      };
    });
  }

  const allValid = results.every(r => r && r.valid);
  return {
    ok: allValid,
    cliVersion: cliInfo.version,
    engine: fallbackItems.length === 0 ? 'ajv-in-process' : (fallbackItems.length === items.length ? 'cli-fallback' : 'mixed'),
    durationMs: Date.now() - t0,
    total: results.length,
    failedCount: results.filter(r => !r.valid).length,
    results,
  };
}

async function fetchSnapshot(cliInfo, { projectId, branch, apiIds, apiBaseUrl, outputPath }) {
  const outPath = outputPath || path.join(os.tmpdir(), `apifox-export-${projectId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  ensureDir(path.dirname(outPath));
  const args = ['export', '--project', String(projectId), '--format', 'apifox', '--no-include-api-cases', '--output', outPath];
  if (branch) args.push('--branch', String(branch));
  if (apiIds && apiIds.length > 0) {
    args.push('--scope', 'apis', '--api-ids', apiIds.join(','));
  }
  const res = await runReadWithRetry(cliInfo, args, { apiBaseUrl, timeoutMs: 30000 });
  if (!res.ok || !fs.existsSync(outPath)) {
    throw new Error(`apifox export failed (${res.ms}ms): ${(res.stderr || res.stdout || res.error || '').slice(0, 500)}`);
  }
  const exp = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const indexed = indexApifoxExport(exp);
  return { exportPath: outPath, exportMs: res.ms, attempts: res.attempts, raw: exp, indexed };
}

function resolvePlaceholders(value, idByOp) {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{op:([^.}]+)\.id\}\}$/);
    if (exact) {
      const resolved = idByOp.get(exact[1]);
      if (resolved === undefined) throw new Error(`Unresolved placeholder ${value}`);
      return /^\d+$/.test(String(resolved)) ? Number(resolved) : resolved;
    }
    return value.replace(/\{\{op:([^.}]+)\.id\}\}/g, (_, opId) => {
      const resolved = idByOp.get(opId);
      if (resolved === undefined) throw new Error(`Unresolved placeholder {{op:${opId}.id}}`);
      return String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map(v => resolvePlaceholders(v, idByOp));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolvePlaceholders(v, idByOp);
    }
    return out;
  }
  return value;
}

function buildTopologicalWaves(operations) {
  const byId = new Map();
  for (const op of operations) {
    if (typeof op.opId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(op.opId)) throw new Error('Invalid operation ID');
    if (!['endpoint', 'schema', 'folder'].includes(op.resource) ||
        !['create', 'update', 'delete', 'skip'].includes(op.action)) {
      throw new Error('Unsupported manifest resource/action');
    }
    if (['create', 'update'].includes(op.action) && !op.payloadFile) throw new Error('Missing payloadFile: ' + op.opId);
    if (['update', 'delete'].includes(op.action) &&
        !/^(?:\d+|\{\{op:[a-zA-Z0-9_-]+\.id\}\})$/.test(String(op.targetId ?? ''))) {
      throw new Error('Invalid targetId: ' + op.opId);
    }
    if (op.schemaKey && !/^[a-z0-9][a-z0-9-]*$/.test(op.schemaKey)) throw new Error('Invalid schemaKey');
    if (byId.has(op.opId)) throw new Error(`Duplicate opId: ${op.opId}`);
    byId.set(op.opId, op);
  }
  const inDegree = new Map();
  const dependents = new Map();
  for (const op of operations) {
    const deps = op.dependsOn || [];
    inDegree.set(op.opId, deps.length);
    for (const d of deps) {
      if (!byId.has(d)) throw new Error(`Operation ${op.opId} depends on unknown opId ${d}`);
      if (!dependents.has(d)) dependents.set(d, []);
      dependents.get(d).push(op.opId);
    }
  }
  const waves = [];
  let ready = operations.filter(op => (inDegree.get(op.opId) || 0) === 0);
  let visited = 0;
  while (ready.length > 0) {
    waves.push(ready);
    visited += ready.length;
    const next = [];
    for (const op of ready) {
      for (const depId of dependents.get(op.opId) || []) {
        const rem = inDegree.get(depId) - 1;
        inDegree.set(depId, rem);
        if (rem === 0) next.push(byId.get(depId));
      }
    }
    ready = next;
  }
  if (visited !== operations.length) {
    throw new Error('Cyclic dependency detected in manifest operations');
  }
  return waves;
}

function schemaKeyForOp(op) {
  if (op.schemaKey) return op.schemaKey;
  if (op.resource === 'endpoint' && op.action === 'create') return 'endpoint-create';
  if (op.resource === 'endpoint' && op.action === 'update') return 'endpoint-update';
  if (op.resource === 'schema' && op.action === 'create') return 'schema-create';
  if (op.resource === 'schema' && op.action === 'update') return 'schema-update';
  if (op.resource === 'folder' && op.action === 'create') return 'folder-create';
  if (op.resource === 'folder' && op.action === 'update') return 'folder-update';
  return null;
}

// Only declare success for values the export actually exposes. Unknown fields
// or server-side transformations require a more specific read-back.
function compareSubmittedFields(expected, actual) {
  const keys = expected && typeof expected === 'object' && !Array.isArray(expected) ? Object.keys(expected) : [];
  if (!keys.length) return { status: 'unknown', reason: 'no_submitted_fields_to_compare' };
  const unconfirmed = keys.filter(key => {
    if (!Object.hasOwn(actual, key)) return true;
    const submitted = expected[key], observed = actual[key];
    if (key === 'method' && typeof submitted === 'string' && typeof observed === 'string') {
      return submitted.toUpperCase() !== observed.toUpperCase();
    }
    if (['moduleId', 'folderId', 'parentId'].includes(key) && submitted != null && observed != null &&
        /^\d+$/.test(String(submitted)) && /^\d+$/.test(String(observed))) return String(submitted) !== String(observed);
    return canonicalDigest(submitted) !== canonicalDigest(observed);
  });
  return unconfirmed.length
    ? { status: 'unknown', reason: 'submitted_fields_not_confirmed', readback: { unconfirmedFields: unconfirmed } }
    : { status: 'verified', readback: { matchedFields: keys } };
}

function readbackVerifier(snapshot) {
  if (!snapshot) return () => ({ status: 'unknown', reason: 'readback_export_failed' });
  const { indexed, raw } = snapshot;
  const byId = rows => new Map(rows.filter(r => r.id != null).map(r => [r.id, r]));
  const endpoints = byId(indexed.endpoints), schemas = byId(indexed.schemas);
  const endpointFolders = byId(indexed.endpointFolders), schemaFolders = byId(indexed.schemaFolders);
  return (rec, expected) => {
    const id = rec.returnedId;
    if (!id || (rec.targetId && rec.targetId !== id)) return { status: 'unknown', reason: 'target_id_unconfirmed' };
    let found = rec.resource === 'endpoint' ? endpoints.get(id) : schemas.get(id);
    if (rec.resource === 'folder') {
      if (endpointFolders.has(id) && schemaFolders.has(id)) return { status: 'unknown', reason: 'ambiguous_folder_id' };
      found = endpointFolders.get(id) || schemaFolders.get(id);
    }
    if (rec.action === 'delete') {
      if (found) return { status: 'failed', reason: 'target_still_present' };
      // An export may omit empty folders. A missing collection is not proof of deletion either.
      const roots = rec.resource === 'endpoint' ? raw.apiCollection : raw.schemaCollection;
      if (rec.resource === 'folder' || !Array.isArray(roots) || !roots.length || !roots.every(r => Array.isArray(r.items))) {
        return { status: 'unknown', reason: 'deletion_not_confirmed' };
      }
      return { status: 'verified', readback: { deletedConfirmed: true } };
    }
    if (!found) return { status: 'unknown', reason: 'not_found_in_readback_export' };
    let observed;
    if (rec.resource === 'folder') {
      observed = { parentId: found.parentId };
      if (found.name) observed.name = found.name;
    } else {
      const node = found._rawNode;
      observed = { ...(rec.resource === 'endpoint' ? node.api : node.schema) };
      if (Object.hasOwn(node, 'name')) observed.name = node.name;
      if (found.folderId != null) observed.folderId = found.folderId;
    }
    return compareSubmittedFields(expected, observed);
  };
}

async function cmdProbe(cliInfo, flags) {
  const noDirect = Boolean(flags['no-direct']);
  const verbose = Boolean(flags.verbose);
  const bin = noDirect ? { available: false, reason: 'disabled-by-flag' } : ensureDirectProxyBinary();
  let directProbe = null;
  if (bin.available) {
    const args = ['-probe', 'api.apifox.com:443'];
    if (flags.ifindex) args.push('-ifindex', String(flags.ifindex));
    const t0 = Date.now();
    try {
      const out = execFileSync(bin.binPath, args, { encoding: 'utf8', timeout: 10000 });
      directProbe = { ...JSON.parse(out.trim()), compiledNow: bin.compiledNow, totalMs: Date.now() - t0 };
    } catch (e) {
      directProbe = { ok: false, error: e.message };
    }
  } else {
    directProbe = { ok: false, reason: bin.reason };
  }

  const proxy = await startDirectProxy({ enabled: !noDirect, ifindex: flags.ifindex || '', verbose });
  try {
    const who = await runReadWithRetry(cliInfo, ['whoami'], { apiBaseUrl: proxy.apiBaseUrl, timeoutMs: 12000 });
    const user = who.parsed?.data ? {
      id: who.parsed.data.id ?? who.parsed.data.userId ?? null,
      username: who.parsed.data.username ?? who.parsed.data.name ?? null,
    } : null;
    console.log(JSON.stringify({
      ok: who.ok,
      cliVersion: cliInfo.version,
      cliJs: cliInfo.cliJs,
      compileCacheDir: COMPILE_CACHE_DIR,
      directProxy: proxy.active ? {
        active: true,
        ifName: proxy.ifName,
        ifIndex: proxy.ifIndex,
        gateway: proxy.gateway,
        resolvedIPs: proxy.resolvedIPs,
        probe: directProbe,
      } : { active: false, reason: proxy.reason },
      whoami: { ok: who.ok, ms: who.ms, user },
    }, null, 2));
  } finally {
    proxy.stop();
  }
}

async function cmdSnapshot(cliInfo, flags) {
  const projectId = flags.project;
  if (!projectId) throw new Error('snapshot requires --project <projectId>');
  const branch = flags.branch || '';
  const apiIds = flags['api-ids'] ? String(flags['api-ids']).split(',').map(s => s.trim()).filter(Boolean) : [];
  const noDirect = Boolean(flags['no-direct']);
  const verbose = Boolean(flags.verbose);

  const t0 = Date.now();
  const proxy = await startDirectProxy({ enabled: !noDirect, ifindex: flags.ifindex || '', verbose });
  try {
    const snap = await fetchSnapshot(cliInfo, {
      projectId,
      branch,
      apiIds,
      apiBaseUrl: proxy.apiBaseUrl,
      outputPath: flags.output || null,
    });
    const cleanIndex = {
      projectId: String(projectId),
      branch: branch || 'default',
      exportedAt: new Date().toISOString(),
      exportPath: flags.output ? snap.exportPath : null,
      counts: {
        modules: snap.indexed.modules.length,
        endpointFolders: snap.indexed.endpointFolders.length,
        schemaFolders: snap.indexed.schemaFolders.length,
        endpoints: snap.indexed.endpoints.length,
        schemas: snap.indexed.schemas.length,
      },
      ...stripRaw(snap.indexed),
    };

    if (flags.index) {
      ensureDir(path.dirname(flags.index));
      fs.writeFileSync(flags.index, JSON.stringify(cleanIndex, null, 2), 'utf8');
    }

    const extracted = [];
    if (flags['extract-dir']) {
      ensureDir(flags['extract-dir']);
      const wantIds = new Set((flags['extract-ids'] ? String(flags['extract-ids']).split(',') : []).map(s => s.trim()).filter(Boolean));
      const wantPaths = new Set((flags['extract-paths'] ? String(flags['extract-paths']).split(',') : []).map(s => s.trim().toUpperCase()).filter(Boolean));
      for (const ep of snap.indexed.endpoints) {
        if ((wantIds.size === 0 && wantPaths.size === 0) || wantIds.has(ep.id) || wantPaths.has(ep.normalizedKey.toUpperCase())) {
          const outFile = path.join(flags['extract-dir'], `endpoint-${ep.id}.json`);
          fs.writeFileSync(outFile, JSON.stringify({
            id: ep.id,
            name: ep.name,
            folderId: ep.folderId,
            folderPath: ep.folderPath,
            moduleId: ep.moduleId,
            contractDigest: ep.contractDigest,
            api: ep._rawNode.api,
          }, null, 2), 'utf8');
          extracted.push({ type: 'endpoint', id: ep.id, key: ep.normalizedKey, file: outFile });
        }
      }
      if (flags['extract-schemas']) {
        const wantSchemas = new Set(String(flags['extract-schemas']).split(',').map(s => s.trim()).filter(Boolean));
        for (const sc of snap.indexed.schemas) {
          if (wantSchemas.has('*') || wantSchemas.has(sc.id) || wantSchemas.has(sc.name)) {
            const outFile = path.join(flags['extract-dir'], `schema-${sc.id || sc.name}.json`);
            fs.writeFileSync(outFile, JSON.stringify({
              id: sc.id,
              name: sc.name,
              folderId: sc.folderId,
              folderPath: sc.folderPath,
              contractDigest: sc.contractDigest,
              schema: sc._rawNode.schema,
            }, null, 2), 'utf8');
            extracted.push({ type: 'schema', id: sc.id, name: sc.name, file: outFile });
          }
        }
      }
    }

    // Remove temporary export if caller didn't request --output
    if (!flags.output && fs.existsSync(snap.exportPath)) {
      try { fs.unlinkSync(snap.exportPath); } catch {}
    }

    const summary = {
      ok: true,
      projectId: String(projectId),
      branch: branch || 'default',
      directProxy: proxy.active ? { active: true, ifName: proxy.ifName, resolvedIPs: proxy.resolvedIPs } : { active: false, reason: proxy.reason },
      timings: { exportMs: snap.exportMs, totalMs: Date.now() - t0, attempts: snap.attempts },
      counts: cleanIndex.counts,
      indexFile: flags.index || null,
      exportFile: flags.output || null,
      extractedCount: extracted.length,
      extracted: extracted.length <= 50 ? extracted : extracted.slice(0, 50),
    };
    console.log(JSON.stringify(flags.index ? summary : { ...summary, index: cleanIndex }, null, 2));
  } finally {
    proxy.stop();
  }
}

async function cmdValidate(cliInfo, flags) {
  let items = [];
  if (flags.manifest) {
    const manifest = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
    buildTopologicalWaves(manifest.operations || []);
    for (const op of manifest.operations || []) {
      if (op.action === 'skip' || op.action === 'delete') continue;
      const schemaKey = schemaKeyForOp(op);
      if (!schemaKey || !op.payloadFile) continue;
      items.push({ opId: op.opId, schemaKey, payloadFile: op.payloadFile });
    }
  } else if (flags.schema && flags.files) {
    const files = String(flags.files).split(',').map(s => s.trim()).filter(Boolean);
    items = files.map((f, i) => ({ opId: `file-${i}`, schemaKey: String(flags.schema), payloadFile: f }));
  } else {
    throw new Error('validate requires (--manifest <file>) or (--schema <key> --files <f1,f2,...>)');
  }
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Number(flags.concurrency || DEFAULT_CONCURRENCY)));
  const report = await validateItems(cliInfo, items, { refreshSchemas: Boolean(flags['refresh-schemas']), concurrency });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(2);
}

async function cmdApply(cliInfo, flags) {
  if (!flags.manifest) throw new Error('apply requires --manifest <manifest.json>');
  const manifest = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
  const projectId = String(flags.project || manifest.projectId || '');
  if (!projectId) throw new Error('projectId is required in manifest or --project');
  const branch = String(flags.branch ?? manifest.branch ?? '');
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Number(flags.concurrency || DEFAULT_CONCURRENCY)));
  const dryRun = Boolean(flags['dry-run']);
  const skipReadback = Boolean(flags['skip-readback']);
  const noDirect = Boolean(flags['no-direct']);
  const verbose = Boolean(flags.verbose);
  const writeTimeoutMs = Number(flags['write-timeout-ms'] || DEFAULT_WRITE_TIMEOUT_MS);

  const operations = manifest.operations || [];
  const waves = buildTopologicalWaves(operations);
  const tStart = Date.now();

  // Step 1: Pre-validate all static payloads (skip ones with unresolved {{op:...}} placeholders until their wave)
  const staticValItems = [];
  for (const op of operations) {
    if (op.action === 'skip' || op.action === 'delete') continue;
    const sk = schemaKeyForOp(op);
    if (!sk || !op.payloadFile) continue;
    const rawText = fs.readFileSync(op.payloadFile, 'utf8');
    if (rawText.includes('{{op:')) continue;
    staticValItems.push({ opId: op.opId, schemaKey: sk, payloadFile: op.payloadFile });
  }
  const valReport = staticValItems.length > 0
    ? await validateItems(cliInfo, staticValItems, { concurrency })
    : { ok: true, durationMs: 0, total: 0, failedCount: 0, results: [] };

  if (!valReport.ok) {
    console.log(JSON.stringify({ ok: false, stage: 'pre-validate', validation: valReport }, null, 2));
    process.exit(2);
  }

  const proxy = await startDirectProxy({ enabled: !noDirect, ifindex: flags.ifindex || '', verbose });
  const tempFiles = [];
  try {
    // Step 2: Pre-write baseline check in ONE batch export
    const needsFullBaseline = operations.some(op => op.resource !== 'endpoint' && op.expectedBaselineDigest);
    const baselineEpIds = [...new Set(operations
      .filter(op => op.resource === 'endpoint' && op.targetId && op.expectedBaselineDigest)
      .map(op => String(op.targetId)))];

    let baselineSnap = null;
    if (needsFullBaseline || baselineEpIds.length > 0) {
      baselineSnap = await fetchSnapshot(cliInfo, {
        projectId,
        branch,
        apiIds: needsFullBaseline ? [] : baselineEpIds,
        apiBaseUrl: proxy.apiBaseUrl,
      });
      tempFiles.push(baselineSnap.exportPath);
    }

    const epById = new Map((baselineSnap?.indexed.endpoints || []).map(e => [e.id, e]));
    const scById = new Map((baselineSnap?.indexed.schemas || []).map(s => [s.id, s]));

    const stateByOp = new Map();
    const idByOp = new Map();
    const submittedPayloads = new Map();

    for (const op of operations) {
      const rec = {
        opId: op.opId,
        resource: op.resource,
        action: op.action,
        stableKey: op.stableKey || null,
        targetId: op.targetId ? String(op.targetId) : null,
        returnedId: null,
        dependsOn: op.dependsOn || [],
        expectedBaselineDigest: op.expectedBaselineDigest || null,
        actualBaselineDigest: null,
        payloadDigest: op.payloadFile && fs.existsSync(op.payloadFile) ? sha256File(op.payloadFile) : null,
        status: op.action === 'skip' ? 'skipped' : 'planned',
        reason: null,
        durationMs: 0,
        readback: null,
      };
      if (op.expectedBaselineDigest && op.targetId) {
        const cur = op.resource === 'endpoint' ? epById.get(String(op.targetId)) : scById.get(String(op.targetId));
        rec.actualBaselineDigest = cur ? cur.contractDigest : null;
        if (!cur || cur.contractDigest !== op.expectedBaselineDigest) {
          rec.status = 'blocked';
          rec.reason = cur ? 'remote_changed_since_plan' : 'target_not_found_in_baseline';
        }
      }
      stateByOp.set(op.opId, rec);
    }

    // Step 3: Execute waves in dependency order
    const tWriteStart = Date.now();
    for (const wave of waves) {
      await runPool(wave, concurrency, async op => {
        const rec = stateByOp.get(op.opId);
        if (rec.status === 'skipped' || rec.status === 'blocked') return;

        // Check if any dependency failed / unknown / blocked
        for (const depId of op.dependsOn || []) {
          const depRec = stateByOp.get(depId);
          if (!depRec || !(['submitted', 'verified', 'skipped'].includes(depRec.status) || (dryRun && depRec.status === 'planned'))) {
            rec.status = 'blocked';
            rec.reason = `dependency_${depId}_${depRec ? depRec.status : 'missing'}`;
            return;
          }
        }

        if (dryRun) {
          rec.status = 'planned';
          rec.reason = 'dry_run';
          return;
        }

        let effectivePayloadFile = op.payloadFile || null;
        if (effectivePayloadFile && op.action !== 'delete') {
          const rawText = fs.readFileSync(effectivePayloadFile, 'utf8');
          if (rawText.includes('{{op:')) {
            const resolvedObj = resolvePlaceholders(JSON.parse(rawText), idByOp);
            const tmpPath = path.join(os.tmpdir(), `apifox-payload-${op.opId}-${Date.now()}.json`);
            fs.writeFileSync(tmpPath, JSON.stringify(resolvedObj), 'utf8');
            tempFiles.push(tmpPath);
            effectivePayloadFile = tmpPath;
            rec.payloadDigest = sha256File(tmpPath);
            const sk = schemaKeyForOp(op);
            if (sk) {
              const v = await validateItems(cliInfo, [{ opId: op.opId, schemaKey: sk, payloadFile: tmpPath, payloadObj: resolvedObj }]);
              if (!v.ok) {
                rec.status = 'failed';
                rec.reason = `resolved_payload_invalid: ${JSON.stringify(v.results[0]?.errors || []).slice(0, 300)}`;
                return;
              }
            }
          }
        }

        const cliArgs = [op.resource, op.action];
        if (op.action === 'update' || op.action === 'delete') {
          const tid = op.targetId ? String(resolvePlaceholders(String(op.targetId), idByOp)) : '';
          if (!tid) {
            rec.status = 'failed';
            rec.reason = 'missing_targetId';
            return;
          }
          rec.targetId = tid;
          cliArgs.push(tid);
        }
        cliArgs.push('--project', projectId);
        if (branch) cliArgs.push('--branch', branch);
        if (effectivePayloadFile && op.action !== 'delete') {
          cliArgs.push('--file', effectivePayloadFile);
          submittedPayloads.set(op.opId, JSON.parse(fs.readFileSync(effectivePayloadFile, 'utf8')));
        }

        // Strict write semantics: NEVER auto-retry mutations!
        const res = await runApifoxCli(cliInfo, cliArgs, { apiBaseUrl: proxy.apiBaseUrl, timeoutMs: writeTimeoutMs });
        rec.durationMs = res.ms;
        if (res.timedOut) {
          rec.status = 'unknown';
          rec.reason = `write_timeout_${writeTimeoutMs}ms`;
          return;
        }
        if (!res.ok) {
          rec.status = 'failed';
          rec.reason = (res.parsed?.error?.message || res.stderr || res.stdout || res.error || 'unknown_error').trim().slice(0, 400);
          return;
        }
        const rid = res.parsed?.data?.id ?? res.parsed?.id ?? rec.targetId ?? null;
        rec.returnedId = rid != null ? String(rid) : null;
        rec.status = 'submitted';
        if (rec.returnedId) idByOp.set(op.opId, rec.returnedId);
      });
    }
    const writeMs = Date.now() - tWriteStart;

    // Step 4: Batch read-back verification in ONE export call
    let readbackMs = 0;
    const submittedOps = [...stateByOp.values()].filter(r => r.status === 'submitted');
    if (!dryRun && !skipReadback && submittedOps.length > 0) {
      const needsFullExport = submittedOps.some(r => r.resource !== 'endpoint' || r.action === 'delete');
      const epIdsToRead = [...new Set(submittedOps.filter(r => r.resource === 'endpoint' && r.returnedId).map(r => r.returnedId))];
      const rbSnap = await fetchSnapshot(cliInfo, {
        projectId,
        branch,
        apiIds: needsFullExport ? [] : epIdsToRead,
        apiBaseUrl: proxy.apiBaseUrl,
      }).catch(() => null);
      if (rbSnap) {
        tempFiles.push(rbSnap.exportPath);
        readbackMs = rbSnap.exportMs;
      }
      const verifyReadback = readbackVerifier(rbSnap);
      for (const rec of submittedOps) {
        const evidence = verifyReadback(rec, submittedPayloads.get(rec.opId));
        Object.assign(rec, evidence);
      }
    }

    const allRecs = [...stateByOp.values()];
    const counts = {
      total: allRecs.length,
      verified: allRecs.filter(r => r.status === 'verified').length,
      submitted: allRecs.filter(r => r.status === 'submitted').length,
      planned: allRecs.filter(r => r.status === 'planned').length,
      skipped: allRecs.filter(r => r.status === 'skipped').length,
      failed: allRecs.filter(r => r.status === 'failed').length,
      unknown: allRecs.filter(r => r.status === 'unknown').length,
      blocked: allRecs.filter(r => r.status === 'blocked').length,
    };

    const output = {
      ok: counts.failed === 0 && counts.unknown === 0 && counts.blocked === 0,
      dryRun,
      projectId,
      branch: branch || 'default',
      cliVersion: cliInfo.version,
      concurrency,
      directProxy: proxy.active ? { active: true, ifName: proxy.ifName, resolvedIPs: proxy.resolvedIPs } : { active: false, reason: proxy.reason },
      timings: {
        validateMs: valReport.durationMs,
        baselineExportMs: baselineSnap ? baselineSnap.exportMs : 0,
        writeMs,
        readbackMs,
        totalMs: Date.now() - tStart,
      },
      counts,
      operations: allRecs,
    };

    if (flags.record) {
      ensureDir(path.dirname(flags.record));
      fs.writeFileSync(flags.record, JSON.stringify(output, null, 2), 'utf8');
    }
    console.log(JSON.stringify(output, null, 2));
    if (!output.ok) process.exitCode = 1;
  } finally {
    proxy.stop();
    for (const f of tempFiles) {
      try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

async function cmdProxy(flags) {
  const listen = String(flags.listen || '127.0.0.1:18999');
  const target = String(flags.target || 'https://api.apifox.com');
  const proxy = await startDirectProxy({
    enabled: true,
    listen,
    target,
    ifindex: flags.ifindex || '',
    verbose: Boolean(flags.verbose),
    watchStdin: false,
  });
  if (!proxy.active) {
    console.error('Failed to start direct proxy:', proxy.reason);
    process.exit(1);
  }
  console.log(JSON.stringify({
    ready: true,
    apiBaseUrl: proxy.apiBaseUrl,
    ifName: proxy.ifName,
    ifIndex: proxy.ifIndex,
    gateway: proxy.gateway,
    resolvedIPs: proxy.resolvedIPs,
    usage: `apifox <command> --api-base-url ${proxy.apiBaseUrl}`,
  }, null, 2));
  await new Promise(() => {});
}

function printHelp() {
  console.log(`Usage: node apifox-batch.mjs <command> [options]

Commands:
  probe       Verify physical-NIC direct bypass (IP_UNICAST_IF + DoH), CLI version, and auth
  snapshot    Single-call full/scoped export + structured folder/endpoint/schema index & digests
  validate    Fast in-process Ajv batch validation using CLI-version-cached schemas
  apply       Authorized batch execution (validate -> baseline export -> wave concurrent writes -> batch read-back)
  proxy       Run standalone physical-NIC direct reverse proxy for manual apifox CLI calls

Common options:
  --project <id>         Apifox project ID
  --branch <name>        Apifox branch name
  --concurrency <n>      Concurrent writes per dependency wave (default: 5, max: 8)
  --no-direct            Disable Windows physical-NIC direct proxy
  --ifindex <n>          Override physical network adapter index
  --verbose              Print proxy connection diagnostics to stderr`);
}

(async () => {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '-h' || flags.help) {
    printHelp();
    return;
  }
  if (cmd === 'proxy') {
    await cmdProxy(flags);
    return;
  }
  const cliInfo = resolveApifoxCli();
  if (cmd === 'probe') return await cmdProbe(cliInfo, flags);
  if (cmd === 'snapshot') return await cmdSnapshot(cliInfo, flags);
  if (cmd === 'validate') return await cmdValidate(cliInfo, flags);
  if (cmd === 'apply') return await cmdApply(cliInfo, flags);
  throw new Error(`Unknown command: ${cmd}`);
})().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
