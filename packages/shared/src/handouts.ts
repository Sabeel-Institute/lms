import type { AttachmentMap } from './coursework';

/**
 * A HANDOUT: text, files or both that a teacher posts to a class. It belongs
 * to the class, not to a session; nothing is due, handed in or tracked. Every
 * student in the class now sees every handout, whenever they joined, and none
 * once the class is archived, whatever the archived-recordings switch says.
 */
export interface HandoutDoc {
  courseId: string;
  cohortId: string;
  title: string;
  /** Markdown in the rich-text vocabulary; empty when the files say it all. */
  body: string;
  files: AttachmentMap;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

export const MAX_HANDOUT_TITLE = 200;
export const MAX_HANDOUT_BODY = 20_000;

/** Where a handout's file is stored. */
export const handoutFileKey = (handoutId: string, fileId: string) => `handouts/${handoutId}/${fileId}`;
