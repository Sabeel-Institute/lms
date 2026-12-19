import { useEffect, useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { INSTITUTE_TIMEZONE, stillOpenLines, sumStillOpen, todayInZone } from '@sabeel/shared';
import { Button, Notice } from './ui';
import { Sheet } from './Sheet';
import { errorText } from '../errors';
import { useOneAtATime } from '../oneAtATime';
import { readClassContents } from '../stillOpen';
import type { CourseRow } from '../structure';
import { getTheme } from '../theme';

const t = getTheme();

/**
 * Archive or Reactivate, asked first. Archiving says what it would cut short,
 * counted when the sheet opens by the same functions the pages count with; a
 * count that cannot be made says so and stops nobody, since archiving is
 * undone by the same button.
 */
export function ArchiveAction({
  what,
  archived,
  classes,
  testID,
  onSetArchived,
  onDelete,
}: {
  what: 'course' | 'cohort';
  archived: boolean;
  /** The course itself, or the cohort's. */
  classes: CourseRow[];
  testID: string;
  onSetArchived: (archived: boolean) => Promise<unknown>;
  /** A course only: offered when it is empty. */
  onDelete?: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<{ lines: string[]; empty: boolean } | 'unknown' | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { active, run } = useOneAtATime();

  // The classes as they are when the sheet opens: a list still arriving or
  // changing under it would start the count again and move the words.
  const [asked, setAsked] = useState<CourseRow[]>([]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setFound(null);
    const today = todayInZone(INSTITUTE_TIMEZONE);
    Promise.all(asked.map((c) => readClassContents(c.id, today)))
      .then((contents) => {
        if (!current) return;
        // A class that is not running has nothing open to cut short.
        const running = contents.filter((_, i) => asked[i].effectiveActive).map((c) => c.open);
        setFound({ lines: stillOpenLines(sumStillOpen(running)), empty: contents.every((c) => c.empty) });
      })
      .catch(() => current && setFound('unknown'));
    return () => {
      current = false;
    };
  }, [open, asked]);

  const act = (key: string, fn: () => Promise<unknown>) =>
    void run(key, async () => {
      setError(null);
      try {
        await fn();
        setOpen(false);
      } catch (e) {
        setError(errorText(e));
      }
    });
  const lines = found && found !== 'unknown' ? found.lines : [];
  const deletable = onDelete !== undefined && found !== null && found !== 'unknown' && found.empty;
  return (
    <>
      <Button
        testID={testID}
        label={archived ? `Reactivate ${what}` : `Archive ${what}`}
        variant="secondary"
        onPress={() => {
          setAsked(classes);
          setDeleting(false);
          setError(null);
          setOpen(true);
        }}
      />
      <Sheet
        visible={open}
        title={deleting ? `Delete this ${what}?` : archived ? `Reactivate this ${what}?` : `Archive this ${what}?`}
        onClose={() => setOpen(false)}
        closeLabel="Cancel"
      >
        {deleting ? (
          <Text style={styles.line}>Its students stay; only their enrolment in it goes. This can’t be undone.</Text>
        ) : archived ? (
          <Text style={styles.line}>
            {what === 'cohort' ? 'Each course in it goes back to the state it was in.' : 'Its students can use it again, unless its whole cohort is archived.'}
          </Text>
        ) : found === null ? (
          <Text style={styles.line}>Checking what is still open…</Text>
        ) : found === 'unknown' ? (
          <Text style={styles.line}>What is still open could not be checked. Archiving can be undone.</Text>
        ) : (
          <>
            {lines.length === 0 ? (
              <Text testID="archive-nothing-open" style={styles.line}>No assignment is taking work, and every register is taken.</Text>
            ) : (
              <>
                <Text style={styles.line}>Still open:</Text>
                {lines.map((l) => (
                  <Text key={l} testID="archive-still-open" style={styles.line}>{`• ${l}`}</Text>
                ))}
              </>
            )}
            <Text style={styles.line}>Students can no longer play its recordings, unless the course is set to keep them open. You can reactivate it later.</Text>
          </>
        )}
        {error ? <Notice tone="error">{error}</Notice> : null}
        {deleting && onDelete ? (
          <Button testID={`${testID}-delete-confirm`} label="Delete permanently" variant="danger" block busy={active === 'delete'} onPress={() =>
              act('delete', () =>
                // Refused, it goes back to the question with Archive on it: the
                // refusal for a course too big to delete says to archive it.
                onDelete().catch((e: unknown) => {
                  setDeleting(false);
                  throw e;
                }),
              )
            }
          />
        ) : (
          <>
            <Button
              testID={`${testID}-confirm`}
              label={archived ? 'Reactivate' : 'Archive'}
              block
              busy={active === 'archive'}
              disabled={!archived && found === null}
              onPress={() => act('archive', () => onSetArchived(!archived))}
            />
            {deletable ? (
              <Button testID={`${testID}-delete`} label="Delete instead" variant="danger" block disabled={active !== null} onPress={() => setDeleting(true)} />
            ) : null}
          </>
        )}
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  line: { fontSize: 15, lineHeight: 22, color: t.text.secondary },
});
