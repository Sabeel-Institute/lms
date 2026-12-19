import type { ReactNode } from 'react';
import { INSTITUTE_TIMEZONE, todayInZone, unbreakableDate } from '@sabeel/shared';
import { Empty, Grid, IconButton, ListRow, Screen } from '../components/ui';
import { useClassHandoutsState, type HandoutRow } from '../handouts';
import type { CourseRow } from '../structure';
import { useMayEdit } from '../courseAccess';

/** A class's handouts, newest first: what both its teachers and its students see. */
export function HandoutList({ handouts, empty, onOpen }: { handouts: HandoutRow[] | null; empty: ReactNode; onOpen: (id: string) => void }) {
  if (handouts === null) return <Empty>Checking the handouts…</Empty>;
  if (handouts.length === 0) return <Empty>{empty}</Empty>;
  return (
    <Grid min={320} rows>
      {handouts.map((h) => {
        const files = Object.keys(h.files).length;
        return (
          <ListRow
            key={h.id}
            testID={`handout-${h.title}`}
            name={h.title}
            detail={[unbreakableDate(todayInZone(INSTITUTE_TIMEZONE, h.createdAt)), files ? `${files} ${files === 1 ? 'file' : 'files'}` : null]
              .filter(Boolean)
              .join(' · ')}
            openLabel={`Open ${h.title}`}
            onPress={() => onOpen(h.id)}
          />
        );
      })}
    </Grid>
  );
}

/** The teachers' list, with the plus that posts one for the class's own staff. */
export function HandoutsScreen({
  cls,
  onOpenCourse,
  onNew,
  onOpen,
}: {
  cls: CourseRow;
  onOpenCourse: () => void;
  onNew: () => void;
  onOpen: (handoutId: string) => void;
}) {
  const handouts = useClassHandoutsState(cls.id);
  const mayEdit = useMayEdit(cls);
  return (
    <Screen
      title="Handouts"
      subtitle={cls.effectiveActive ? undefined : 'Closed to students while the course is archived'}
      parent={{ label: cls.name, testID: 'up-to-course-from-handouts', onPress: onOpenCourse }}
      width="list"
      actions={mayEdit && cls.effectiveActive ? <IconButton testID="handout-new" icon="add" label="New handout" onPress={onNew} /> : undefined}
    >
      <HandoutList
        handouts={handouts}
        empty={
          mayEdit
            ? 'No handouts yet. Everyone in the class sees one as soon as you post it, and so does anyone who joins later.'
            : 'No handouts yet.'
        }
        onOpen={onOpen}
      />
    </Screen>
  );
}
