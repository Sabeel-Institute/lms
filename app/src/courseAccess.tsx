import { createContext, useContext, type ReactNode } from 'react';
import type { CourseDoc } from '@sabeel/shared';
import { Notice, Screen } from './components/ui';

/**
 * WHO MAY CHANGE A COURSE. Every staff member reads every course; changing
 * one is for an admin and the course's own teachers (`managerUids`), as the
 * server's `requireCourseScope` decides. A screen hides what it would refuse,
 * and says the course is view only. Adding a student is the one change open
 * to every teacher, in any running course.
 */
const StaffContext = createContext<{ uid: string; isAdmin: boolean } | null>(null);

export function StaffAccess({ uid, isAdmin, children }: { uid: string; isAdmin: boolean; children: ReactNode }) {
  return <StaffContext.Provider value={{ uid, isAdmin }}>{children}</StaffContext.Provider>;
}

/** Whether the signed-in staff member may change this course. False for a student. */
export function useMayEdit(cls: Pick<CourseDoc, 'managerUids'>): boolean {
  const staff = useContext(StaffContext);
  return staff !== null && (staff.isAdmin || cls.managerUids.includes(staff.uid));
}

/**
 * An editor for a course, opened by a link by someone who may not change it:
 * says so, rather than a form whose every save is refused.
 */
export function EditGate({ cls, children }: { cls: Pick<CourseDoc, 'managerUids' | 'name'>; children: ReactNode }) {
  if (useMayEdit(cls)) return <>{children}</>;
  return (
    <Screen title={cls.name}>
      <Notice tone="info">View only: you don&apos;t teach this course, so it can&apos;t be changed here.</Notice>
    </Screen>
  );
}
