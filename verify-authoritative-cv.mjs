#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCareerOpsRoot } from './path-resolver.mjs';

const SCHEMA_VERSION = 1;

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function within(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function blocked(code, message, details = {}) {
  return { status: 'BLOCKED', code, message, ...details };
}

function safeFile(root, relPath, allowedRoot, label) {
  if (typeof relPath !== 'string' || !relPath || isAbsolute(relPath)
      || relPath.split(/[\\/]/).some(part => part === '..' || part === '.' || part === '')) {
    return { error: blocked('unsafe-path', `${label} path must be a safe relative path.`) };
  }
  const candidate = resolve(root, relPath);
  if (!within(allowedRoot, candidate)) {
    return { error: blocked('unsafe-path', `${label} path is outside its approved location.`) };
  }
  try {
    let cursor = root;
    const pieces = relPath.split(/[\\/]/);
    for (let index = 0; index < pieces.length; index += 1) {
      cursor = resolve(cursor, pieces[index]);
      const component = lstatSync(cursor);
      if (component.isSymbolicLink()) {
        return { error: blocked('unsafe-filesystem-reference', `${label} path contains a symbolic link.`) };
      }
      if (index < pieces.length - 1 && !component.isDirectory()) {
        return { error: blocked('unsafe-filesystem-reference', `${label} path crosses a non-directory component.`) };
      }
    }
    const realAllowed = realpathSync(allowedRoot);
    const realCandidate = realpathSync(candidate);
    if (!within(realAllowed, realCandidate)) {
      return { error: blocked('unsafe-filesystem-reference', `${label} resolves outside its approved location.`) };
    }
    const info = lstatSync(candidate);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { error: blocked('unsafe-filesystem-reference', `${label} must be a regular file, not a link or special file.`) };
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { error: blocked(`${label}-missing`, `${label} file is missing.`) };
    return { error: blocked('filesystem-error', `Cannot inspect ${label}: ${error.message}`) };
  }
  return { path: candidate };
}

export function verifyAuthoritativeCv(root = getCareerOpsRoot()) {
  const dataRoot = resolve(root);
  const manifestRel = 'documents/authoritative-cv.json';
  const manifestResult = safeFile(dataRoot, manifestRel, join(dataRoot, 'documents'), 'manifest');
  if (manifestResult.error) return manifestResult.error;

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestResult.path, 'utf8'));
  } catch (error) {
    return blocked('invalid-manifest', `Manifest is unreadable or invalid JSON: ${error.message}`);
  }
  if (!manifest || manifest.schema_version !== SCHEMA_VERSION
      || manifest.status !== 'reconciled-approved'
      || typeof manifest.version !== 'string' || !manifest.version.trim() || manifest.version.length > 64
      || !manifest.source || typeof manifest.source !== 'object'
      || manifest.source.type !== 'user-provided-original'
      || typeof manifest.source.original_filename !== 'string'
      || typeof manifest.source.registered_path !== 'string'
      || !Number.isSafeInteger(manifest.source.size_bytes) || manifest.source.size_bytes < 0
      || !/^[a-f0-9]{64}$/.test(manifest.source.sha256 || '')
      || !manifest.derivative || typeof manifest.derivative !== 'object'
      || manifest.derivative.path !== 'cv.md'
      || !/^[a-f0-9]{64}$/.test(manifest.derivative.sha256 || '')
      || manifest.derivative.source_fingerprint !== manifest.source.sha256
      || manifest.reconciliation?.status !== 'approved'
      || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.reconciliation?.approved_on || '')
      || manifest.reconciliation?.record !== 'documents/CV_RECONCILIATION.md') {
    return blocked('invalid-manifest', 'Manifest schema or approved reconciliation fields are invalid.');
  }

  const masterResult = safeFile(dataRoot, manifest.source.registered_path,
    join(dataRoot, 'documents'), 'master');
  if (masterResult.error) return masterResult.error;
  const derivativeResult = safeFile(dataRoot, manifest.derivative.path, dataRoot, 'derivative');
  if (derivativeResult.error) return derivativeResult.error;
  const reconciliationResult = safeFile(dataRoot, manifest.reconciliation.record,
    join(dataRoot, 'documents'), 'reconciliation-record');
  if (reconciliationResult.error) return reconciliationResult.error;

  const masterStat = lstatSync(masterResult.path);
  if (masterStat.size !== manifest.source.size_bytes) {
    return blocked('master-size-mismatch', 'Authoritative master size does not match registration.');
  }
  const masterHash = sha256(masterResult.path);
  if (masterHash !== manifest.source.sha256) {
    return blocked('master-hash-mismatch', 'Authoritative master SHA-256 does not match registration.');
  }
  const derivativeHash = sha256(derivativeResult.path);
  if (derivativeHash !== manifest.derivative.sha256) {
    return blocked('derivative-hash-mismatch', 'cv.md does not match the approved derivative fingerprint.');
  }

  return {
    status: 'PASS', code: 'verified', message: 'Authoritative master and approved cv.md derivative verified.',
    data_root: dataRoot,
    schema_version: manifest.schema_version,
    document_version: manifest.version,
    master_sha256: masterHash,
    master_size_bytes: masterStat.size,
    derivative_path: manifest.derivative.path,
    derivative_sha256: derivativeHash,
    source_fingerprint: manifest.derivative.source_fingerprint,
    approved_on: manifest.reconciliation.approved_on,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = verifyAuthoritativeCv();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.status === 'PASS' ? 0 : 1;
}
