import { Collapsible, Empty, Grid, Notice, Screen } from '../components/ui';
import { useListenerFailed } from '../liveQuery';
import { useAllCoursesState, type CourseRow } from '../structure';
import { CourseCard } from './CoursesScreen';

/**
 * A teacher's courses: their own first, then every other running course,
 * which they read but do not change (`useMayEdit`), then the archived ones.
 */
export function MyCoursesScreen({
  uid,
  onOpen,
}: {
  uid: string;
  onOpen: (cls: CourseRow) => void;
}) {
  /*
   * THE `State` VARIANT, so "none have arrived" is not rendered as "there are
   * none": a teacher whose access was granted an hour ago would otherwise read
   * "You are not assigned to any courses yet" for the length of every load.
   */
  const loaded = useAllCoursesState(true);
  const courses = loaded ?? [];
  // A REFUSAL IS NOT A LOAD: `useLiveQuery` resets to `empty` on a listener
  // error as well, and `Screen` shows the error banner itself.
  const failed = useListenerFailed(['allCourses']);
  const checking = loaded === null && !failed;
  const mine = courses.filter((c) => c.effectiveActive && c.managerUids.includes(uid));
  const others = courses.filter((c) => c.effectiveActive && !c.managerUids.includes(uid));
  const past = courses.filter((c) => !c.effectiveActive);
  return (
    <Screen title="Courses" width="list">
      {checking ? (
        <Empty>Checking your courses…</Empty>
      ) : loaded === null ? (
        <Empty>Your courses could not be read. The message above says why.</Empty>
      ) : mine.length === 0 ? (
        <>
          <Empty>You are not assigned to any running courses.</Empty>
          <Notice tone="info">
            An administrator assigns courses. You can open every course below, and add students to any that is running.
          </Notice>
        </>
      ) : (
        <Grid min={330}>
          {mine.map((c) => (
            <CourseCard key={c.id} cls={c} onOpen={onOpen} />
          ))}
        </Grid>
      )}
      {others.length > 0 ? (
        <Collapsible testID="courses-others" title="Other courses" count={others.length}>
          <Grid min={330} rows>
            {others.map((c) => (
              <CourseCard key={c.id} cls={c} onOpen={onOpen} />
            ))}
          </Grid>
        </Collapsible>
      ) : null}
      {past.length > 0 ? (
        <Collapsible testID="courses-archived" title="Archived" count={past.length}>
          <Grid min={330} rows>
            {past.map((c) => (
              <CourseCard key={c.id} cls={c} onOpen={onOpen} />
            ))}
          </Grid>
        </Collapsible>
      ) : null}
    </Screen>
  );
}
