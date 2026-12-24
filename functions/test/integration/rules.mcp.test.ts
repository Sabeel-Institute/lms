import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { COLLECTIONS, EMULATOR_PROJECT_ID, type AuditEntryDoc } from '@sabeel/shared';
import { MCP_READS, mayReadEntry } from '../../src/mcpRecords';
import { seedStaffRecords } from './staffRecords';

/**
 * AN ASSISTANT SEES WHAT ITS TEACHER SEES, AND NO MORE. The MCP server reads
 * with the Admin SDK, which the rules do not hold, so its own list of what it
 * reads is held here to what `firestore.rules` opens to a teacher: neither
 * side can move without the other.
 */
let env: RulesTestEnvironment;
const TEACHER = 'mcp-rules-teacher';
const ADMIN = 'mcp-rules-admin';

beforeAll(async () => {
  const value = process.env.FIRESTORE_EMULATOR_HOST;
  if (!value) throw new Error('FIRESTORE_EMULATOR_HOST is unset — run via npm run test:emulator');
  const [host, port] = value.split(':');
  env = await initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: { host, port: Number(port), rules: readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8') },
  });
  await env.clearFirestore();
  await seedStaffRecords(env, { [TEACHER]: 'manager', [ADMIN]: 'admin' });
});
afterAll(async () => env?.cleanup());

const as = (uid: string, role: 'manager' | 'admin') => env.authenticatedContext(uid, { role, status: 'active' }).firestore();
const allowed = (p: Promise<unknown>) => p.then(() => true, () => false);

describe('the MCP server’s reads', () => {
  it('are exactly the collections a teacher may list, but for the audit log and the copies nothing reads', async () => {
    // The app's settings are public, and a student's own copy of their mark
    // says nothing the register does not.
    const LEFT_OUT = [COLLECTIONS.auditLog, COLLECTIONS.config, COLLECTIONS.attendanceRecords, COLLECTIONS.completionEvents];
    const listable: string[] = [];
    for (const name of Object.values(COLLECTIONS)) {
      if ((LEFT_OUT as string[]).includes(name)) continue;
      if (await allowed(getDocs(collection(as(TEACHER, 'manager'), name)))) listable.push(name);
    }
    expect(listable.sort()).toEqual([...MCP_READS].sort());
  });

  it('show a teacher and an administrator the audit entries the rules do', async () => {
    const entry = (over: Partial<AuditEntryDoc>): AuditEntryDoc => ({ at: 1, actorUid: ADMIN, actorRole: 'admin', action: 'createCohort', courseId: null, targets: {}, ...over });
    const entries: Record<string, AuditEntryDoc> = {
      cohort: entry({ targets: { cohortId: 'k' } }),
      staff: entry({ action: 'setStaffAccess', targets: { uid: 'x' } }),
      inClass: entry({ action: 'submitAttendance', courseId: 'c' }),
      account: entry({ action: 'createStudent', targets: { studentUid: 's' } }),
      accountOfNobody: entry({ action: 'createStudent' }),
      studentButNotAccount: entry({ action: 'overrideCompletion', targets: { studentUid: 's' } }),
      own: entry({ actorUid: TEACHER }),
    };
    await env.withSecurityRulesDisabled(async (ctx) => {
      for (const [id, e] of Object.entries(entries)) await setDoc(doc(ctx.firestore(), COLLECTIONS.auditLog, id), e);
    });
    for (const [uid, role] of [[TEACHER, 'manager'], [ADMIN, 'admin']] as const) {
      for (const [id, e] of Object.entries(entries)) {
        const byRules = await allowed(getDoc(doc(as(uid, role), COLLECTIONS.auditLog, id)));
        expect({ id, role, sees: mayReadEntry({ uid, admin: role === 'admin' }, e) }).toEqual({ id, role, sees: byRules });
      }
    }
  });
});
