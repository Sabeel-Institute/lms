import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELP_FILMS_PREFIX, HELP_VARIANTS, HELP_VIDEOS, helpVariantsFor, helpVideoKey, helpVideosFor } from '../src';

describe('the help films', () => {
  it('are named once each', () => {
    const ids = HELP_VIDEOS.map((v) => v.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('show a student the students’ films and nothing of the staff’s', () => {
    const mine = helpVideosFor('student');
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((v) => v.audience === 'student')).toBe(true);
    expect(mine.length).toBe(HELP_VIDEOS.filter((v) => v.audience === 'student').length);
  });

  it('show staff every film, the students’ included, so they can help a student through one', () => {
    for (const role of ['manager', 'admin'] as const) {
      expect(helpVideosFor(role).map((v) => v.id)).toEqual(HELP_VIDEOS.map((v) => v.id));
    }
    // Every audience is represented, or "every film" would prove nothing.
    expect(new Set(HELP_VIDEOS.map((v) => v.audience))).toEqual(new Set(['student', 'staff', 'admin']));
  });

  it('shows a website-only film on the website, and never lists it in the native apps', () => {
    const film = HELP_VIDEOS.find((v) => v.id === 'staff-import-students');
    expect(film).toMatchObject({ audience: 'staff', websiteOnly: true });
    for (const role of ['student', 'manager', 'admin'] as const) {
      const web = helpVideosFor(role, 'web');
      const native = helpVideosFor(role, 'native');
      expect(web.some((v) => v.id === 'staff-import-students')).toBe(role !== 'student');
      expect(native.some((v) => v.websiteOnly)).toBe(false);
      expect(native.map((v) => v.id)).not.toContain('staff-import-students');
    }
  });

  it('gives a website-only film only its computer cut', () => {
    const film = HELP_VIDEOS.find((v) => v.id === 'staff-import-students');
    expect(film).toBeDefined();
    expect(helpVariantsFor(film!)).toEqual(['computer']);
    const normal = HELP_VIDEOS.find((v) => !v.websiteOnly);
    expect(normal).toBeDefined();
    expect(helpVariantsFor(normal!)).toEqual(HELP_VARIANTS);
  });

  it('are kept under help/ in the bucket, one file per cut and kind', () => {
    expect(helpVideoKey('student-to-do', 'phone', 'video')).toBe('help/student-to-do-phone.mp4');
    expect(helpVideoKey('student-to-do', 'computer', 'captions')).toBe('help/student-to-do-computer.vtt');
  });

  // `films publish` puts them where ci-tools.json says; the functions sign links where this says.
  it('are published to the bucket and folder the functions serve them from', () => {
    const settings = JSON.parse(readFileSync(join(__dirname, '../../../ci-tools.json'), 'utf8'));
    const bucket = (env: string) => /^MEDIA_BUCKET=(.+)$/m.exec(readFileSync(join(__dirname, `../../../functions/.env.${env}`), 'utf8'))?.[1]?.trim();
    expect(settings.films.publish).toEqual({ r2: bucket('oursabeel-lms'), prefix: HELP_FILMS_PREFIX });
  });
});
