import { describe, expect, it } from 'vitest';
import { outstandingTags } from './sessionTodo';

const TODAY = '2026-12-07';
const met = { date: '2026-12-01', attendanceSubmittedAt: null, recordingId: null, notRecorded: false };

describe('the Sessions list tags', () => {
  it('a class that met with nothing done owes both', () => {
    expect(outstandingTags(met, TODAY)).toEqual(['Attendance not taken', 'No recording']);
  });

  it('a class meeting today is already owed', () => {
    expect(outstandingTags({ ...met, date: TODAY }, TODAY)).toEqual(['Attendance not taken', 'No recording']);
  });

  it('a class still to come owes nothing yet', () => {
    expect(outstandingTags({ ...met, date: '2026-12-08' }, TODAY)).toEqual([]);
  });

  it('a class marked not recorded still owes its attendance', () => {
    expect(outstandingTags({ ...met, notRecorded: true }, TODAY)).toEqual(['Attendance not taken']);
  });

  it('a class with its register and recording owes nothing', () => {
    expect(outstandingTags({ ...met, attendanceSubmittedAt: 1, recordingId: 'r1' }, TODAY)).toEqual([]);
  });
});
