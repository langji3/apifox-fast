import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const batch = fileURLToPath(new URL('../skills/apifox-fast/scripts/apifox-batch.mjs', import.meta.url));

// A local fixture CLI: no network, credentials or Apifox installation.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apifox-offline-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'bin', 'cli.cjs');
  fs.mkdirSync(path.dirname(cli));
  fs.writeFileSync(cli, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync('calls.txt', args.slice(0, 2).join(' ') + '\\n');
    if (args[0] === 'export') {
      fs.writeFileSync(args[args.indexOf('--output') + 1], fs.readFileSync('export.json'));
    }
    console.log(JSON.stringify({success:true, data:{id: args[1] === 'update' ? args[2] : '42'}}));
  `);
  return (ops, extra = [], snapshot = {apiCollection: [], schemaCollection: []}) => {
    const operations = ops.map((op, i) => {
      const { payload, ...rest } = op;
      if (payload === undefined) return rest;
      const file = path.join(dir, i + '.json');
      fs.writeFileSync(file, JSON.stringify(payload));
      return { ...rest, payloadFile: file };
    });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({projectId:'1', branch:'test', operations}));
    fs.writeFileSync(path.join(dir, 'export.json'), JSON.stringify(snapshot));
    const result = spawnSync(process.execPath, [batch, 'apply', '--manifest', 'manifest.json', '--no-direct', ...extra], {
      cwd:dir, encoding:'utf8', env:{ ...process.env, HOME:dir, USERPROFILE:dir, APIFOX_CLI_JS:cli },
    });
    const log = path.join(dir, 'calls.txt');
    return { ...result, output: JSON.parse(result.stdout || result.stderr), calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  };
}

test('dry-run plans both waves without submitting writes', t => {
  const result = fixture(t)([
    {opId:'f', resource:'folder', action:'create', payload:{ name:'Docs' }},
    {opId:'e', resource:'endpoint', action:'create', dependsOn:['f'], payload:{ name:'Item', folderId:'{{op:f.id}}' }},
  ], ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.output.operations.map(r => r.status), ['planned','planned']);
  assert.doesNotMatch(result.calls, /(?:folder|endpoint) create/);
});

test('only matching submitted fields count as verified, including nested schema content', t => {
  const result = fixture(t)([
    {opId:'ok', resource:'endpoint', action:'update', targetId:'51', payload:{name:'New', method:'POST', folderId:1}},
    {opId:'stale', resource:'schema', action:'update', targetId:'52', payload:{jsonSchema:{type:'integer'}}},
    {opId:'missing-folder', resource:'folder', action:'create', payload:{name:'Docs'}},
  ], [], {
    apiCollection:[{id:1, items:[{name:'New', api:{id:51, method:'post'}}]}],
    schemaCollection:[{id:2, items:[{name:'Record', schema:{id:52, jsonSchema:{type:'string'}}}]}],
  });
  assert.equal(result.status, 1, result.stderr);
  const [ok, stale, missing] = result.output.operations;
  assert.equal(ok.status, 'verified');
  assert.equal(stale.status, 'unknown');
  assert.deepEqual(stale.readback.unconfirmedFields, ['jsonSchema']);
  assert.equal(missing.status, 'unknown');
});

test('unknown resource/action blocks whole batch before any CLI call', t => {
  const result = fixture(t)([
    {opId:'valid', resource:'folder', action:'create', payload:{name:'ok'}},
    {opId:'invalid', resource:'other', action:'create', payload:{}},
  ]);
  assert.equal(result.status, 1);
  assert.match(result.output.error, /Unsupported manifest/);
  assert.equal(result.calls, '');
});
