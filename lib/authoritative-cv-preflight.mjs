import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { verifyAuthoritativeCv } from '../verify-authoritative-cv.mjs';

const REQUIRED_MARKER = 'config/cv-authority-required';

/**
 * Enforce this checkout's registered CV gate in native CLI entry points.
 * Generic Career Ops clones remain unaffected unless their user layer opts in.
 */
export function assertAuthoritativeCvIfRequired(root = getCareerOpsRoot()) {
  const marker = join(root, REQUIRED_MARKER);
  let markerStat;
  try {
    markerStat = lstatSync(marker);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot inspect authoritative CV requirement marker: ${error.message}`);
    // A registration opts this data root into enforcement even if its marker
    // was accidentally removed. Truly unregistered upstream installs stay optional.
    try {
      lstatSync(join(root, 'documents', 'authoritative-cv.json'));
    } catch (registrationError) {
      if (registrationError.code === 'ENOENT') return null;
      throw new Error(`Cannot inspect authoritative CV registration: ${registrationError.message}`);
    }
    throw new Error(`Authoritative CV requirement marker is missing: ${REQUIRED_MARKER}`);
  }
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new Error(`Authoritative CV requirement marker is unsafe: ${REQUIRED_MARKER}`);
  }
  let markerContent;
  try {
    markerContent = readFileSync(marker, 'utf8').trim();
  } catch (error) {
    throw new Error(`Cannot read authoritative CV requirement marker: ${error.message}`);
  }
  if (markerContent !== 'required') {
    throw new Error(`Authoritative CV requirement marker is malformed: ${REQUIRED_MARKER}`);
  }
  const result = verifyAuthoritativeCv(root);
  if (result.status !== 'PASS') {
    throw new Error(`Authoritative CV preflight ${result.status}: ${JSON.stringify(result)}`);
  }
  return result;
}

/** Existing HTML and LaTeX paths do not preserve a registered Word layout. */
export function assertTemplateCvAllowed(root = getCareerOpsRoot()) {
  if (assertAuthoritativeCvIfRequired(root)) {
    throw new Error('Use the registered Word master via cv-revise, and export PDF from the validated DOCX.');
  }
}
