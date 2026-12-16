import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * DERIVED-STATE TRIGGERS MUST RETRY. V2 document triggers do not retry by
 * default, so one transient failure left assignments, attendance projections,
 * coursework tallies or the device sweep permanently stale until the source
 * document happened to change again. Each handler is idempotent and re-reads
 * stored truth, so a retry is safe and converges.
 */
const SRC = resolve(import.meta.dirname, '..', '..', 'src');
const source = (file: string) => readFileSync(resolve(SRC, file), 'utf8');

const DERIVED = [
  ['assignmentsTrigger.ts', 'onRecordingWritten'],
  ['assignmentsTrigger.ts', 'onSessionWritten'],
  ['courseworkTallies.ts', 'onSubmissionTallied'],
  ['courseworkTallies.ts', 'onGradeTallied'],
  ['courseworkTallies.ts', 'onCourseworkTallied'],
  ['notifyTrigger.ts', 'onDeviceRegistered'],
  ['notifyTrigger.ts', 'onAssignmentWritten'],
  ['notifyTrigger.ts', 'onGivenRecordingWritten'],
] as const;

function declaration(file: string, name: string): string {
  const src = source(file);
  const start = src.indexOf(`export const ${name}`);
  if (start < 0) return '';
  const rest = src.slice(start + 1);
  const end = rest.search(/\nexport (?:const|async function|function) /);
  return src.slice(start, end < 0 ? undefined : start + 1 + end);
}

describe('derived-state triggers retry', () => {
  it.each(DERIVED)('%s %s declares retry: true', (file, name) => {
    const decl = declaration(file, name);
    expect(decl, `${name} not found in ${file}`).not.toBe('');
    expect(decl).toMatch(/retry:\s*true/);
  });
});
