import { useCallback, useEffect, useRef, useState } from 'react';
import { collection, doc } from 'firebase/firestore';
import { StyleSheet, Text } from 'react-native';
import { COLLECTIONS, normalizeMarkdown, type AttachmentMap } from '@sabeel/shared';
import { Attachments } from '../components/Attachments';
import { InstructionsEditor } from '../components/InstructionsEditor';
import { useLeaveGuard } from '../components/LeaveGuard';
import { Button, Card, ConfirmDanger, Empty, Field, Notice, Screen } from '../components/ui';
import { removeAttachment } from '../coursework';
import { errorText } from '../errors';
import { db } from '../firebase';
import { createHandout, deleteHandout, updateHandout, type HandoutInput, type HandoutRow } from '../handouts';
import { useOneAtATime } from '../oneAtATime';
import type { CourseRow } from '../structure';
import { getTheme, spacing } from '../theme';

const t = getTheme();

/**
 * Posting a handout, or changing one: a title, text, files, any of the two
 * but not neither. There is no draft and no date; posting it shows it to the
 * class at once. Its files work as an assignment's do (`CourseworkEditScreen`):
 * held under a reserved id until a new one is posted, and changed at once on
 * one already posted.
 */
export function HandoutEditScreen({
  cls,
  existing,
  onSaved,
  onDeleted,
  onOpenCourse,
}: {
  cls: CourseRow;
  existing: HandoutRow | null;
  onSaved: (handoutId: string) => void;
  onDeleted: () => void;
  onOpenCourse: () => void;
}) {
  const [title, setTitle] = useState(existing?.title ?? '');
  const [body, setBody] = useState(existing?.body ?? '');
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const onBusyChange = useCallback((b: boolean) => setUploading(b), []);
  const [reservedId] = useState(() => doc(collection(db, COLLECTIONS.handouts)).id);
  const [heldFiles, setHeldFiles] = useState<AttachmentMap>({});
  const held = useRef(heldFiles);
  held.current = heldFiles;
  const posted = useRef(false);
  // Left without posting, a new handout takes its files with it.
  useEffect(
    () => () => {
      if (posted.current) return;
      for (const fileId of Object.keys(held.current)) {
        void removeAttachment({ handoutId: reservedId, fileId, held: true }).catch(() => undefined);
      }
    },
    [reservedId],
  );

  // What the form was opened with, which the server holds a save against.
  const [stored] = useState<HandoutInput>({ title: existing?.title ?? '', body: existing?.body ?? '' });
  const input: HandoutInput = { title: title.trim(), body: body.trim() };
  const files = existing ? existing.files : heldFiles;
  const ready = !!input.title && (!!input.body || Object.keys(files).length > 0) && !uploading;
  const dirty =
    input.title !== stored.title ||
    normalizeMarkdown(input.body) !== normalizeMarkdown(stored.body) ||
    (!existing && Object.keys(heldFiles).length > 0);

  const { active, run: once } = useOneAtATime();
  const inFlight = useRef<Promise<boolean> | null>(null);
  const leaveRequested = useRef(false);
  const guard = useLeaveGuard({
    when: dirty || active !== null || uploading,
    settle: async () => {
      const flight = inFlight.current;
      if (uploading || !flight) return false;
      leaveRequested.current = true;
      return flight;
    },
    prompt: uploading
      ? { title: 'A file is still uploading', message: 'Leave now and it stops.', stay: 'Stay', leave: 'Leave and stop it' }
      : {
          title: existing ? 'Discard your changes?' : 'Discard this handout?',
          message: existing ? 'Your changes to this handout are not saved.' : 'It is not posted, and nothing of it is kept.',
          stay: 'Keep editing',
          leave: 'Discard',
        },
  });

  const act = (key: string, fn: () => Promise<() => void>) =>
    void once(key, async () => {
      setError(null);
      let done!: (ok: boolean) => void;
      inFlight.current = new Promise<boolean>((resolve) => {
        done = resolve;
      });
      try {
        const then = await fn();
        done(true);
        if (!leaveRequested.current) {
          guard.leaveFreely();
          then();
        }
      } catch (e) {
        setError(errorText(e));
        done(false);
      } finally {
        inFlight.current = null;
        leaveRequested.current = false;
      }
    });

  if (!cls.effectiveActive) {
    return (
      <Screen
        title={existing ? 'Edit handout' : 'New handout'}
        parent={{ label: cls.name, testID: 'up-to-course-from-handout-edit', onPress: onOpenCourse }}
        width="read"
      >
        {guard.element}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Empty>This course is archived. Its handouts cannot be changed.</Empty>
      </Screen>
    );
  }

  return (
    <Screen
      title={existing ? 'Edit handout' : 'New handout'}
      parent={{ label: cls.name, testID: 'up-to-course-from-handout-edit', onPress: onOpenCourse }}
      width="read"
    >
      {guard.element}
      <Card>
        <Field testID="handout-title" label="Title" value={title} onChangeText={setTitle} autoCapitalize="words" />
        <InstructionsEditor testID="handout-body" label="Text" placeholder="Anything the class should read" value={body} onChange={setBody} />
        <Attachments
          target="handout"
          itemId={existing?.id ?? reservedId}
          courseId={cls.id}
          files={files}
          onHeld={existing ? undefined : setHeldFiles}
          editable
          onBusyChange={onBusyChange}
          removalWarning={existing ? 'Students lose it at once. Discard does not bring it back.' : undefined}
        />
        <Text style={styles.hint}>
          {existing
            ? 'Files are added and removed at once: students see the change straight away, before Save changes.'
            : 'Worksheets, scans, slides, pictures and audio; up to ten, 25 MB each.'}
        </Text>
      </Card>
      {existing ? null : (
        <Text style={styles.hint}>
          {`Everyone in ${cls.name} sees it, and so does anyone who joins later. Posting notifies them.`}
        </Text>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <ConfirmDanger
        enabled={!!existing}
        label="Delete handout"
        confirmLabel="Delete permanently"
        warning="Delete this handout and its files? Students lose it at once. This can't be undone."
        busy={active === 'delete'}
        testID="handout-delete"
        confirmTestID="handout-delete-confirm"
        onConfirm={() =>
          act('delete', async () => {
            await deleteHandout({ handoutId: (existing as HandoutRow).id });
            return onDeleted;
          })
        }
      >
        <Button
          testID="handout-save"
          label={existing ? 'Save changes' : 'Post'}
          busy={active === 'save'}
          disabled={!ready || (!!existing && !dirty) || (active !== null && active !== 'save')}
          onPress={() =>
            act('save', async () => {
              if (existing) {
                await updateHandout({ handoutId: existing.id, ...input, ifUnchanged: stored });
                return () => onSaved(existing.id);
              }
              const { id } = await createHandout({ courseId: cls.id, ...input, id: reservedId, held: Object.keys(held.current) });
              posted.current = true;
              return () => onSaved(id);
            })
          }
        />
        {uploading ? <Text style={styles.hint}>Ready once every file is up.</Text> : null}
      </ConfirmDanger>
    </Screen>
  );
}

const styles = StyleSheet.create({
  hint: { fontSize: 13, color: t.text.secondary, marginTop: spacing(2), marginBottom: spacing(3) },
});
