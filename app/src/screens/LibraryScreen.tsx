import { useMemo, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Icon } from '../icons';
import {
  hasLedger,
  isVisibleToStudents,
  mediaSummary,
  startingItem,
  unbreakableDate,
  type RecordingStatus,
} from '@sabeel/shared';
import {
  Empty,
  Grid,
  IconButton,
  Screen,
  StatusChip,
  statusWord,
  useGridCell,
} from '../components/ui';
import { Select } from '../components/Select';
import { useAllRecordingsState, type RecordingRow } from '../recordings';
import { useListenerFailed } from '../liveQuery';
import {
  useAllCoursesState,
  useCohortName,
  useCohorts,
  type CourseRow,
} from '../structure';
import {
  WHOLE_LIBRARY,
  cohortOptions,
  courseOptions,
  inScope,
  isNarrowed,
  pickCohort,
  type LibraryScope,
} from '../libraryFilters';
import { getTheme, spacing } from '../theme';

const t = getTheme();
// One empty list, not a fresh `[]` per render: the lists below feed memos.
const NO_COURSES: CourseRow[] = [];
const NO_RECORDINGS: RecordingRow[] = [];
type StatusFilter = 'all' | RecordingStatus;
/**
 * The filter, and the words a person reads on it.
 *
 * THE LABELS COME FROM `statusWord`, not from a second map beside this one. A
 * recording's status is written in two places on this screen — the filter and
 * the chip on every row — and they were two independent spellings of the same
 * six values, each carrying its own `needsAttention: 'needs attention'`.
 * Capitalised here, as the cohort and course choices beside it are.
 */
const STATUSES: { value: StatusFilter; label: string }[] = (
  ['all', 'published', 'draft', 'archived', 'unpublished', 'needsAttention'] as StatusFilter[]
).map((value) => {
  const word = value === 'all' ? 'all statuses' : statusWord(value);
  return { value, label: word.charAt(0).toUpperCase() + word.slice(1) };
});

/**
 * The cross-cohort recording library with status counts: every recording of
 * every course, for every staff member, narrowed by cohort, course and status.
 */
export function LibraryScreen({
  onPlay,
  onOpenProgress,
}: {
  onPlay: (recording: RecordingRow, cls: CourseRow) => void;
  onOpenProgress: (recording: RecordingRow, cls: CourseRow) => void;
}) {
  const [status, setStatus] = useState<StatusFilter>('all');
  const [scope, setScope] = useState<LibraryScope>(WHOLE_LIBRARY);
  // Real course rows so the flat list can show which course each recording
  // is in, and the ledger it opens shows the course NAME, not the raw id.
  // Every staff member reads every course's recordings (`firestore.rules`).
  const allCourses = useAllCoursesState(true);
  // A course name alone is ambiguous across cohorts; this library spans them.
  const cohortNameOf = useCohortName();
  const cohorts = useCohorts(true);

  const courses = allCourses ?? NO_COURSES;
  const cohortChoices = useMemo(() => cohortOptions(cohorts, courses), [cohorts, courses]);
  const courseChoices = useMemo(
    () => courseOptions(courses, scope.cohortId, cohortNameOf),
    [courses, scope.cohortId, cohortNameOf],
  );
  const narrowed = isNarrowed(status, scope);
  const clear = () => {
    setStatus('all');
    setScope(WHOLE_LIBRARY);
  };

  return (
    <Screen
      title="Recording library"
      width="list"
    >
      <View style={styles.filter}>
        {/* Cohort first, then course: the cohort narrows what the course
            dropdown offers, never the other way round (`libraryFilters`). The
            status last: it narrows whatever the two have chosen. */}
        <View style={styles.scope}>
          <Select
            testID="library-cohort"
            label="Cohort"
            value={scope.cohortId}
            options={cohortChoices}
            onChange={(cohortId) => setScope((s) => pickCohort(s, cohortId, courses))}
          />
          <Select
            testID="library-course"
            label="Course"
            value={scope.courseId}
            options={courseChoices}
            onChange={(courseId) => setScope((s) => ({ ...s, courseId }))}
          />
          <Select
            testID="library-status"
            label="Status"
            value={status}
            options={STATUSES}
            onChange={(v) => setStatus(v as StatusFilter)}
          />
          {/* Only ever present when there is something to clear, so it is
              never a dead control. A bare ×: it undoes, it does not act. */}
          {narrowed ? (
            // The dropdowns' own top margin, so the × sits level with them.
            <View style={styles.clear}>
              <IconButton testID="library-clear" icon="close" bare label="Clear filters" onPress={clear} />
            </View>
          ) : null}
        </View>
      </View>

      <AdminLibrary
        status={status}
        scope={scope}
        courses={allCourses}
        cohortNameOf={cohortNameOf}
        onPlay={onPlay}
        onOpenProgress={onOpenProgress}
      />
    </Screen>
  );
}

function AdminLibrary({
  status,
  scope,
  courses,
  cohortNameOf,
  onPlay,
  onOpenProgress,
}: {
  status: StatusFilter;
  scope: LibraryScope;
  /** `null` until the course list has arrived — see the note on the wait below. */
  courses: CourseRow[] | null;
  cohortNameOf: (cohortId: string) => string;
  onPlay: (r: RecordingRow, c: CourseRow) => void;
  onOpenProgress: (r: RecordingRow, c: CourseRow) => void;
}) {
  // `null` until the recordings listener answers — so "No recordings match"
  // waits for both halves, the courses and the recordings.
  const allState = useAllRecordingsState(true);
  const all = allState ?? NO_RECORDINGS;
  const coursesFailed = useListenerFailed(['allCourses']);
  const courseById = useMemo(() => new Map((courses ?? []).map((c) => [c.id, c])), [courses]);
  // The cohort and course scope first, then the status within it — so the
  // counts line describes the term or course being looked at, and the status
  // pills break THAT down rather than the whole institute.
  const scoped = useMemo(() => all.filter((r) => inScope(r, scope)), [all, scope]);
  const filtered = useMemo(
    () => (status === 'all' ? scoped : scoped.filter((r) => r.status === status)),
    [scoped, status],
  );
  const clsFor = (r: RecordingRow): CourseRow =>
    courseById.get(r.courseId) ??
    // Fallback for a recording whose course was deleted: still openable, and the
    // id at least tells you which course is missing.
    ({ id: r.courseId, name: r.courseId, cohortId: r.cohortId } as CourseRow);
  return (
    <>
      <Counts recordings={scoped} />
      {/* THE COURSES, NOT THE RECORDINGS, ARE WHAT THIS WAITS FOR. Every row
          names its course, and `clsFor`'s fallback — meant for a recording
          whose course was deleted — otherwise fires for EVERY row on a cold
          load, printing a raw Firestore id where the course name goes and
          carrying it into the ledger this list opens. */}
      {courses === null || allState === null ? (
        <Empty>{coursesFailed ? 'The library could not be read.' : 'Loading the library…'}</Empty>
      ) : filtered.length === 0 ? (
        <Empty>No recordings match these filters.</Empty>
      ) : (
        <Grid min={330} rows>
          {filtered.map((r) => {
            const cls = clsFor(r);
            return (
              <RecordingLine
                key={r.id}
                r={r}
                courseName={cls.name}
                cohortName={cohortNameOf(cls.cohortId)}
                onPlay={() => onPlay(r, cls)}
                onOpenProgress={() => onOpenProgress(r, cls)}
              />
            );
          })}
        </Grid>
      )}
    </>
  );
}

function Counts({ recordings }: { recordings: RecordingRow[] }) {
  const published = recordings.filter((r) => isVisibleToStudents(r.status)).length;
  const attention = recordings.filter((r) => r.status === 'needsAttention').length;
  return (
    <Text style={styles.counts}>
      {recordings.length} total · {published} published
      {attention > 0 ? ` · ${attention} ${attention === 1 ? 'needs' : 'need'} attention` : ''}
    </Text>
  );
}

/**
 * One recording: a large play icon, then its title, where it is from and its
 * state. THE WHOLE ROW PLAYS — the icon says so — and Progress is a small icon
 * at its end, outside that target, for staff following who has listened. A
 * recording with nothing to play is not a button at all.
 */
function RecordingLine({
  r,
  courseName,
  cohortName,
  onPlay,
  onOpenProgress,
}: {
  r: RecordingRow;
  courseName?: string;
  cohortName?: string;
  onPlay: () => void;
  onOpenProgress: () => void;
}) {
  const inGrid = useGridCell();
  const playable = startingItem(r.media, r.defaultVersion) !== null;
  const body: ReactNode = (
    <>
      <Icon
        name={playable ? 'play-circle-outline' : 'hourglass-empty'}
        size={40}
        color={playable ? t.text.accent : t.text.muted}
      />
      <View style={styles.text}>
        <Text style={styles.title}>{r.title}</Text>
        {/* Admin flat list shows the course AND its cohort — a course name alone
            is ambiguous across cohorts. The manager view groups by course, so it
            passes no courseName. */}
        {courseName ? (
          <Text style={styles.sub}>{cohortName ? `${courseName} · ${cohortName}` : courseName}</Text>
        ) : null}
        <View style={styles.meta}>
          <StatusChip status={r.status} />
          <Text style={styles.sub}>
            {[
              r.durationSec ? `${Math.round(r.durationSec / 60)} min` : playable ? 'length unknown' : 'nothing to play',
              mediaSummary(r.media),
              // Unbreakable: a wrap split the date at its hyphens.
              r.date ? unbreakableDate(r.date) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
      </View>
    </>
  );
  return (
    <View style={[styles.row, inGrid]}>
      {playable ? (
        <Pressable
          testID={`library-play-${r.title}`}
          accessibilityRole="button"
          accessibilityLabel={`Play ${r.title}`}
          onPress={onPlay}
          style={({ pressed }) => [styles.play, pressed ? styles.pressed : null]}
        >
          {body}
        </Pressable>
      ) : (
        <View style={styles.play}>{body}</View>
      )}
      {hasLedger(r) ? (
        <IconButton
          testID={`library-progress-${r.title}`}
          icon="insights"
          bare
          label={`Progress of ${r.title}`}
          onPress={onOpenProgress}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  filter: { marginBottom: spacing(4) },
  // Wraps: three dropdowns and a clear control are one line on a laptop and
  // two on a 320px phone.
  scope: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing(2),
  },
  clear: { marginTop: spacing(2) },
  counts: { fontSize: 13, color: t.text.secondary, marginBottom: spacing(2) },
  row: {
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing(1),
    backgroundColor: t.bg.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: t.border.subtle,
    paddingRight: spacing(2),
  },
  play: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing(3),
    paddingVertical: spacing(3),
    paddingLeft: spacing(3),
  },
  pressed: { opacity: 0.85 },
  text: { flex: 1, minWidth: 0 },
  title: { fontSize: 16, fontWeight: '600', color: t.text.primary },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: spacing(2), rowGap: spacing(1), marginTop: spacing(1) },
  sub: { fontSize: 13, color: t.text.secondary, marginTop: 2 },
});
