import { describe, expect, it } from 'vitest';
import { joinLinkProblem } from '../src/joinLink';
import { stillOpenInClass, stillOpenLines, sumStillOpen } from '../src/stillOpen';
import { courseworkTally, type CourseworkDoc } from '../src/coursework';
import { INSTITUTE_TIMEZONE } from '../src/constants';

describe('a join link', () => {
  it('takes a meeting link with its passcode', () => {
    expect(joinLinkProblem('https://us02web.zoom.us/j/1234567890?pwd=abc.1')).toBeNull();
  });
  it.each(['zoom.us/j/1', 'http://zoom.us/j/1', 'javascript:alert(1)', 'https://', 'https://zoom.us/j/1 and the passcode', `https://zoom.us/${'x'.repeat(1001)}`])(
    'refuses %s',
    (url) => expect(joinLinkProblem(url)).not.toBeNull(),
  );
});

describe('what archiving a class would cut short', () => {
  const today = '2026-12-15';
  const cw = (over: Partial<CourseworkDoc> & { id: string }) =>
    ({ status: 'posted', dueDate: '2026-12-20', lateUntil: null, closedAt: null, grading: { kind: 'scale' }, ...over }) as CourseworkDoc & { id: string };
  const nothing = {
    coursework: [],
    tallies: new Map(),
    sessions: [],
    assignments: [],
    given: [],
    published: new Set<string>(),
    enrolled: new Set<string>(),
  };

  it('is nothing for a class whose work and dates are all behind it', () => {
    const open = stillOpenInClass(
      {
        ...nothing,
        coursework: [cw({ id: 'past', dueDate: '2026-12-01' }), cw({ id: 'draft', status: 'draft' })],
        tallies: new Map([['past', courseworkTally({ kind: 'scale' }, [], new Map(), INSTITUTE_TIMEZONE)]]),
        sessions: [{ date: '2026-12-01', attendanceSubmittedAt: 5 }, { date: '2026-12-30', attendanceSubmittedAt: null }],
        assignments: [{ recordingId: 'r1', active: true, dueDate: '2026-12-14' }],
      },
      today,
    );
    expect(stillOpenLines(open, 'close')).toEqual([]);
  });

  it('counts an assignment taking late work, a register not taken, and each recording once, to its last date', () => {
    const open = stillOpenInClass(
      {
        ...nothing,
        coursework: [cw({ id: 'late', dueDate: '2026-12-10', lateUntil: '2026-12-17' })],
        sessions: [{ date: today, attendanceSubmittedAt: null }],
        assignments: [
          { recordingId: 'r1', active: true, dueDate: '2026-12-18' },
          { recordingId: 'r1', active: true, dueDate: '2026-12-25' },
          { recordingId: 'r2', active: false, dueDate: '2026-12-30' },
        ],
        // One plays. The next was unpublished, and the last given to someone
        // who has since left: neither plays for anybody.
        given: [
          { recordingId: 'r3', openUntil: '2026-12-19', studentUid: 'here' },
          { recordingId: 'r4', openUntil: '2027-01-19', studentUid: 'here' },
          { recordingId: 'r5', openUntil: '2027-01-20', studentUid: 'left' },
        ],
        published: new Set(['r1', 'r3', 'r5']),
        enrolled: new Set(['here']),
      },
      today,
    );
    expect(open).toMatchObject({ assignments: 1, registers: 1, recordings: 2, recordingsUntil: '2026-12-25' });
    // What becomes of the recordings is the class's own switch.
    expect(stillOpenLines(open, 'close').join(' ')).toContain('Archiving closes them');
    expect(stillOpenLines(open, 'stay').join(' ')).toContain('They stay open until their dates');
    expect(sumStillOpen([open, open])).toMatchObject({ assignments: 2, recordings: 4, recordingsUntil: '2026-12-25' });
  });
});
