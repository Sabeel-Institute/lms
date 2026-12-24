import { WEB_APP_URL } from './constants';

/**
 * The website's address of what an answer is about, for an assistant to hand
 * the person it reads for (`functions/src/mcpAnswers.ts`). The app's tests
 * resolve each one through its own route table (`linkPaths.test.ts`).
 */
export const staffLinks = {
  course: (courseId: string) => `${WEB_APP_URL}courses/${courseId}`,
  session: (courseId: string, sessionId: string) => `${WEB_APP_URL}courses/${courseId}/sessions/${sessionId}`,
  assignment: (courseId: string, courseworkId: string) => `${WEB_APP_URL}courses/${courseId}/assignments/${courseworkId}`,
  handout: (courseId: string, handoutId: string) => `${WEB_APP_URL}courses/${courseId}/handouts/${handoutId}`,
  student: (studentUid: string) => `${WEB_APP_URL}students/${studentUid}`,
} as const;
