import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyAuthoritativeCv } from '../verify-authoritative-cv.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-master-'));
  mkdirSync(join(root, 'documents'));
  const master = Buffer.from('fixture master version 69');
  const derivative = Buffer.from('# approved cv derivative\n');
  writeFileSync(join(root, 'documents', 'master.docx'), master);
  writeFileSync(join(root, 'documents', 'CV_RECONCILIATION.md'), 'approved fixture record');
  writeFileSync(join(root, 'cv.md'), derivative);
  const manifest = {
    schema_version: 1,
    version: '69',
    status: 'reconciled-approved',
    source: { type: 'user-provided-original', original_filename: 'master.docx',
      registered_path: 'documents/master.docx', size_bytes: master.length, sha256: hash(master) },
    derivative: { path: 'cv.md', sha256: hash(derivative), source_fingerprint: hash(master) },
    reconciliation: { status: 'approved', approved_on: '2026-11-25', record: 'documents/CV_RECONCILIATION.md' },
  };
  const manifestPath = join(root, 'documents', 'authoritative-cv.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, master, derivative, manifest, manifestPath,
    clean() { rmSync(root, { recursive: true, force: true }); } };
}

test('valid master and approved derivative pass', t => {
  const f = fixture(); t.after(f.clean);
  assert.equal(verifyAuthoritativeCv(f.root).status, 'PASS');
});

test('missing master blocks without falling back to an older file', t => {
  const f = fixture(); t.after(f.clean);
  writeFileSync(join(f.root, 'documents', 'older-master.docx'), 'old');
  rmSync(join(f.root, 'documents', 'master.docx'));
  const result = verifyAuthoritativeCv(f.root);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'master-missing');
});

test('modified master blocks', t => {
  const f = fixture(); t.after(f.clean);
  writeFileSync(join(f.root, 'documents', 'master.docx'), 'tampered master');
  assert.equal(verifyAuthoritativeCv(f.root).code, 'master-size-mismatch');
});

test('modified or stale derivative blocks', t => {
  const f = fixture(); t.after(f.clean);
  writeFileSync(join(f.root, 'cv.md'), 'changed');
  assert.equal(verifyAuthoritativeCv(f.root).code, 'derivative-hash-mismatch');
});

test('missing and invalid manifests block', t => {
  const f = fixture(); t.after(f.clean);
  rmSync(f.manifestPath);
  assert.equal(verifyAuthoritativeCv(f.root).code, 'manifest-missing');
  writeFileSync(f.manifestPath, '{');
  assert.equal(verifyAuthoritativeCv(f.root).code, 'invalid-manifest');
});

test('unsafe traversal path blocks', t => {
  const f = fixture(); t.after(f.clean);
  f.manifest.source.registered_path = '../outside.docx';
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  assert.equal(verifyAuthoritativeCv(f.root).code, 'unsafe-path');
});

test('unapproved derivative or wrong source fingerprint blocks', t => {
  const f = fixture(); t.after(f.clean);
  f.manifest.reconciliation.status = 'pending';
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  assert.equal(verifyAuthoritativeCv(f.root).code, 'invalid-manifest');
  f.manifest.reconciliation.status = 'approved';
  f.manifest.derivative.source_fingerprint = '0'.repeat(64);
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  assert.equal(verifyAuthoritativeCv(f.root).code, 'invalid-manifest');
});

test('registration supports a future approved CV document version', t => {
  const f = fixture(); t.after(f.clean);
  f.manifest.version = '70';
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  const result = verifyAuthoritativeCv(f.root);
  assert.equal(result.status, 'PASS');
  assert.equal(result.document_version, '70');
});

test('direct CV builder invocation blocks on stale derivative before touching payload/output', t => {
  const f = fixture(); t.after(f.clean);
  mkdirSync(join(f.root, 'config'));
  writeFileSync(join(f.root, 'config', 'cv-authority-required'), 'required');
  writeFileSync(join(f.root, 'cv.md'), 'stale derivative');
  const output = join(f.root, 'output', 'must-not-exist.html');
  const run = spawnSync(process.execPath, [join(repoRoot, 'build-cv-html.mjs'),
    join(f.root, 'missing-input.json'), output], {
    cwd: repoRoot,
    env: { ...process.env, CAREER_OPS_ROOT: f.root },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /derivative-hash-mismatch/);
  assert.equal(existsSync(output), false);
});

test('registered authority remains enforced when its marker is missing', t => {
  const f = fixture(); t.after(f.clean);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { assertAuthoritativeCvIfRequired } from ${JSON.stringify(new URL('../lib/authoritative-cv-preflight.mjs', import.meta.url).href)}; assertAuthoritativeCvIfRequired();`], {
    cwd: repoRoot, env: { ...process.env, CAREER_OPS_ROOT: f.root }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /marker is missing/);
});

test('malformed authority marker blocks instead of disabling enforcement', t => {
  const f = fixture(); t.after(f.clean);
  mkdirSync(join(f.root, 'config'));
  writeFileSync(join(f.root, 'config', 'cv-authority-required'), 'optional');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { assertAuthoritativeCvIfRequired } from ${JSON.stringify(new URL('../lib/authoritative-cv-preflight.mjs', import.meta.url).href)}; assertAuthoritativeCvIfRequired();`], {
    cwd: repoRoot, env: { ...process.env, CAREER_OPS_ROOT: f.root }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /marker is malformed/);
});

test('direct oferta evidence tool invocation blocks on modified master before reading JD/CV', t => {
  const f = fixture(); t.after(f.clean);
  mkdirSync(join(f.root, 'config'));
  writeFileSync(join(f.root, 'config', 'cv-authority-required'), 'required');
  writeFileSync(join(f.root, 'documents', 'master.docx'), 'modified source');
  const jdPath = join(f.root, 'job.md');
  writeFileSync(jdPath, '## Requirements\n- Python\n');
  const run = spawnSync(process.execPath, [join(repoRoot, 'jd-skill-gap.mjs'), jdPath], {
    cwd: repoRoot,
    env: { ...process.env, CAREER_OPS_ROOT: f.root },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /master-size-mismatch/);
  assert.equal(run.stdout, '');
});

test('direct DOCX helper invocation blocks on missing current master despite older master present', t => {
  const f = fixture(); t.after(f.clean);
  writeFileSync(join(f.root, 'documents', 'older.docx'), 'older source');
  rmSync(join(f.root, 'documents', 'master.docx'));
  mkdirSync(join(f.root, 'output'));
  const output = join(f.root, 'output', 'must-not-exist.docx');
  const helper = join(repoRoot, 'scripts', 'cv_revise_docx.py');
  const run = spawnSync('python', [helper, '--output', output], {
    cwd: repoRoot,
    env: { ...process.env, CAREER_OPS_ROOT: f.root },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /master-missing/);
  assert.equal(existsSync(output), false);
});

test('direct workflow instructions require preflight before candidate CV evidence', async t => {
  const f = await import('node:fs/promises');
  const modes = [
    'oferta.md', 'pdf.md', 'text.md', 'latex.md', 'apply.md', 'auto-pipeline.md', 'cv-revise.md',
    'es/oferta.md', 'zh/oferta.md', 'zh-TW/oferta.md', 'da/oferta.md', 'pl/oferta.md',
    'pt/oferta.md', 'ru/oferta.md', 'ua/oferta.md', 'zh-TW/apply.md', 'zh/apply.md',
    'da/apply.md', 'sg/apply.md', 'ru/apply.md', 'ua/apply.md', 'tr/auto-pipeline.md', 'tr/pdf.md',
  ];
  for (const mode of modes) {
    const content = await f.readFile(new URL(`../modes/${mode}`, import.meta.url), 'utf8');
    assert.match(content, /verify-authoritative-cv\.mjs/);
  }
});

for (const mode of ['gambit', 'proposal']) {
  test(`${mode} requires a passing CV preflight before reading CV context`, t => {
    const instructions = readFileSync(new URL(`../modes/${mode}.md`, import.meta.url), 'utf8');
    const firstCvMention = instructions.indexOf('`cv.md`');
    assert.ok(firstCvMention >= 0, `${mode} must declare its CV input`);
    const beforeCvRead = instructions.slice(0, firstCvMention);
    const preflight = beforeCvRead.match(/`node (verify-authoritative-cv\.mjs)`/);
    assert.ok(preflight, `${mode} must run the verifier before reading cv.md`);
    assert.match(beforeCvRead.slice(preflight.index), /exit code 0[^.]+status: "PASS"/);
    assert.match(beforeCvRead.slice(preflight.index), /Otherwise, stop[^.]+report/i);

    const router = readFileSync(new URL('../.agents/skills/career-ops/SKILL.md', import.meta.url), 'utf8');
    const routerPreflight = router.match(/^\*\*Authoritative CV preflight:\*\* (.+)/m)?.[1] ?? '';
    assert.ok(routerPreflight.includes(`\`${mode}\``), `${mode} must be gated in the router`);
    assert.match(routerPreflight, /before[^.]+doctor\.mjs/i);

    const f = fixture(); t.after(f.clean);
    writeFileSync(join(f.root, 'cv.md'), 'stale derivative');
    const blocked = spawnSync(process.execPath, [preflight[1]], {
      cwd: repoRoot, env: { ...process.env, CAREER_OPS_ROOT: f.root }, encoding: 'utf8',
    });
    assert.equal(blocked.status, 1, blocked.stderr);
    const receipt = JSON.parse(blocked.stdout);
    assert.equal(receipt.status, 'BLOCKED');
    assert.equal(receipt.code, 'derivative-hash-mismatch');
  });
}
