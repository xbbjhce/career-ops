// The CV preflight must stop every generator and checker that reads or renders a
// CV. Each case uses a throwaway data root with synthetic files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const BLOCKED = /derivative-hash-mismatch/;
const TEMPLATE_REFUSED = /Use the registered Word master/;
const PREFLIGHT = /Authoritative CV preflight|derivative-hash-mismatch|registered Word master/;

function fixture(t, { stale = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['documents', 'config', 'output']) mkdirSync(join(root, dir));
  const put = (path, body) => writeFileSync(join(root, path), body);
  const master = Buffer.from('synthetic master');
  const cv = '# Alex Example\n\n## Experience\n\n### Example Co -- Remote\n**Support Engineer**\n2020 - 2024\n- Fixed things.\n';
  put('documents/master.docx', master);
  put('documents/CV_RECONCILIATION.md', 'synthetic approval');
  put('cv.md', cv);
  put('documents/authoritative-cv.json', JSON.stringify({
    schema_version: 1, version: '1', status: 'reconciled-approved',
    source: { type: 'user-provided-original', original_filename: 'master.docx',
      registered_path: 'documents/master.docx', size_bytes: master.length, sha256: hash(master) },
    derivative: { path: 'cv.md', sha256: hash(cv), source_fingerprint: hash(master) },
    reconciliation: { status: 'approved', approved_on: '2026-01-01', record: 'documents/CV_RECONCILIATION.md' },
  }));
  put('config/cv-authority-required', 'required');
  if (stale) put('cv.md', `${cv}changed after approval\n`);
  put('output/cv-in.html', '<!doctype html><html><body><p>Alex Example</p></body></html>');
  put('output/cv-in.tex', '\\documentclass{article}\\begin{document}Alex Example\\end{document}\n');
  put('output/payload.json', JSON.stringify({ name: 'Alex Example', experience: [] }));
  put('output/target.md', '# Alex Example\n\nSupport Engineer.\n');
  put('output/batch.json', JSON.stringify([{ input: 'cv-in.html', output: 'cv-batch.pdf' }]));
  return { root, at: path => join(root, 'output', path), outputs: () => readdirSync(join(root, 'output')).sort() };
}

function run(f, script, args) {
  const env = { ...process.env, CAREER_OPS_ROOT: f.root };
  delete env.CAREER_OPS_TRACKER;
  delete env.CAREER_OPS_PROFILE;
  delete env.CAREER_OPS_PDF_SHARED;
  return spawnSync(process.execPath, [join(repoRoot, script), ...args], { cwd: repoRoot, env, encoding: 'utf8', timeout: 60000 });
}

const ENTRY_POINTS = [
  ['generate-pdf.mjs', f => [f.at('cv-in.html'), f.at('cv-out.pdf')]],
  ['generate-pdf.mjs', f => [`--batch=${f.at('batch.json')}`]],
  ['generate-latex.mjs', f => [f.at('cv-in.tex'), f.at('cv-out.pdf')]],
  ['build-cv-latex.mjs', f => [f.at('payload.json'), f.at('cv-out.tex')]],
  ['verify-cv-facts.mjs', f => [f.at('target.md')]],
  ['verify-cv-structure.mjs', f => [f.at('payload.json')]],
  ['cv-title-check.mjs', f => [f.at('payload.json')]],
];

for (const [script, args] of ENTRY_POINTS) {
  const label = `${script}${script === 'generate-pdf.mjs' ? (args({ at: p => p })[0].startsWith('--batch') ? ' --batch' : ' single render') : ''}`;
  test(`${label} stops on a stale cv.md and writes nothing`, t => {
    const f = fixture(t, { stale: true });
    const before = f.outputs();
    const result = run(f, script, args(f));
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, BLOCKED);
    assert.deepEqual(f.outputs(), before);
  });
}

// A registered Word master also rules out template rendering, even when the check passes.
for (const [label, script, args, output] of [
  ['generate-pdf.mjs single render', 'generate-pdf.mjs', f => [f.at('cv-in.html'), f.at('cv-out.pdf')], 'cv-out.pdf'],
  ['generate-pdf.mjs --batch entry', 'generate-pdf.mjs', f => [`--batch=${f.at('batch.json')}`], 'cv-batch.pdf'],
  ['generate-latex.mjs', 'generate-latex.mjs', f => [f.at('cv-in.tex'), f.at('cv-out.pdf')], 'cv-out.pdf'],
  ['build-cv-latex.mjs', 'build-cv-latex.mjs', f => [f.at('payload.json'), f.at('cv-out.tex')], 'cv-out.tex'],
]) {
  test(`${label} refuses a template CV for a registered master`, t => {
    const f = fixture(t);
    const result = run(f, script, args(f));
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(`${result.stdout}${result.stderr}`, TEMPLATE_REFUSED);
    assert.equal(existsSync(f.at(output)), false);
  });
}

for (const script of ['verify-cv-facts.mjs', 'verify-cv-structure.mjs', 'cv-title-check.mjs']) {
  test(`${script} is not stopped when the check passes`, t => {
    const f = fixture(t);
    const result = run(f, script, [f.at(script === 'verify-cv-facts.mjs' ? 'target.md' : 'payload.json')]);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, PREFLIGHT);
  });
}

test('renderHtmlToPdf refuses a CV but still renders a cover letter', t => {
  const f = fixture(t);
  const probe = `
    import { renderHtmlToPdf } from ${JSON.stringify(new URL('../generate-pdf.mjs', import.meta.url).href)};
    const root = ${JSON.stringify(f.root)};
    for (const kind of ['cv', 'cover']) {
      try {
        await renderHtmlToPdf('<p>x</p>', root + '/output/' + kind + '-direct.pdf', {
          kind, workspaceRoot: root, styleTokens: {},
          // The template check runs once the browser is up, before any page opens.
          launchBrowser: async () => ({
            newPage: async () => { throw new Error('reached-page'); },
            newContext: async () => { throw new Error('reached-page'); },
            close: async () => {},
          }),
        });
      } catch (error) { console.log(kind + ': ' + error.message); }
    }`;
  const env = { ...process.env, CAREER_OPS_ROOT: f.root };
  delete env.CAREER_OPS_TRACKER;
  delete env.CAREER_OPS_PDF_SHARED;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: repoRoot, env, encoding: 'utf8', timeout: 60000 });
  assert.match(result.stdout, /^cv: Use the registered Word master/m, result.stderr);
  assert.match(result.stdout, /^cover: .*reached-page/m, result.stderr);
  assert.equal(existsSync(f.at('cv-direct.pdf')), false);
});

// openai-tailor sends the CV to an endpoint, so a local server counts requests.
async function tailor(t, f) {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop',
        message: { content: '<!DOCTYPE html><html><body><p>Alex Example</p></body></html>' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  writeFileSync(join(f.root, 'config', 'profile.yml'), 'name: Alex Example\n');
  writeFileSync(join(f.root, 'jd.txt'), 'Support Engineer. Troubleshoot customer issues.\n');
  writeFileSync(join(f.root, '001-acme.md'), '# Acme - Support Engineer\n');
  const env = { ...process.env, CAREER_OPS_ROOT: f.root };
  for (const key of Object.keys(env)) {
    if (key.startsWith('OPENAI_') || key === 'CAREER_OPS_PROFILE' || key === 'CAREER_OPS_MAX_TOKENS') delete env[key];
  }
  const child = spawn(process.execPath, [join(repoRoot, 'openai-tailor.mjs'), '--jd', 'jd.txt', '--report', '001-acme.md',
    '--url', `http://127.0.0.1:${server.address().port}/v1`, '--model', 'test-model'], { cwd: f.root, env, timeout: 60000 });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const status = await new Promise(resolve => child.on('close', resolve));
  return { status, stdout, stderr, requests };
}

for (const [label, options, drop, expected] of [
  ['a registered master', {}, [], TEMPLATE_REFUSED],
  ['a stale cv.md', { stale: true }, [], BLOCKED],
  ['a registration with its marker removed', {}, ['config/cv-authority-required'], /marker is missing/],
]) {
  test(`openai-tailor.mjs sends and writes nothing for ${label}`, async t => {
    const f = fixture(t, options);
    for (const path of drop) rmSync(join(f.root, path));
    const before = f.outputs();
    const result = await tailor(t, f);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, expected);
    assert.equal(result.requests, 0);
    assert.deepEqual(f.outputs(), before);
  });
}

test('openai-tailor.mjs still works for an unregistered install', async t => {
  const f = fixture(t);
  rmSync(join(f.root, 'config', 'cv-authority-required'));
  rmSync(join(f.root, 'documents'), { recursive: true });
  const result = await tailor(t, f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests, 1);
  assert.ok(f.outputs().includes('cv-alex-example-001-acme.html'), f.outputs().join(', '));
});
