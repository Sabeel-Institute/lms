import { describe, expect, it } from 'vitest';
import { joinLinkProblem } from '../src/joinLink';
import { stillOpenInClass, stillOpenLines, sumStillOpen } from '../src/stillOpen';
import type { CourseworkDoc } from '../src/coursework';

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
  const cw = (over: Partial<CourseworkDoc>) =>
    ({ status: 'posted', dueDate: '2026-12-20', lateUntil: null, closedAt: null, ...over }) as CourseworkDoc;

  it('is nothing for a class whose work and dates are all behind it', () => {
    const open = stillOpenInClass(
      {
        coursework: [cw({ dueDate: '2026-12-01' }), cw({ status: 'draft' }), cw({ closedAt: 5 })],
        sessions: [{ date: '2026-12-01', attendanceSubmittedAt: 5 }, { date: '2026-12-30', attendanceSubmittedAt: null }],
      },
      today,
    );
    expect(stillOpenLines(open)).toEqual([]);
  });

  it('counts an assignment taking late work and a register not taken, and adds a cohort’s classes', () => {
    const open = stillOpenInClass(
      { coursework: [cw({ dueDate: '2026-12-10', lateUntil: '2026-12-17' })], sessions: [{ date: today, attendanceSubmittedAt: null }] },
      today,
    );
    expect(stillOpenLines(open)).toEqual(['1 assignment is still taking work. Nothing more can be handed in.', '1 session has no attendance taken.']);
    expect(sumStillOpen([open, open])).toEqual({ assignments: 2, registers: 2 });
  });
});
