import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  MAX_IMPORT_ROWS,
  MAX_STUDENT_NAME,
  cleanEmail,
  guessColumns,
  importProblems,
  importRows,
  isShouted,
  titleCaseName,
  toImportSheet,
  type ImportColumns,
  type ImportResult,
  type ImportRow,
  type ImportSheet,
} from '@sabeel/shared';
import { Button, Card, Empty, IconButton, Notice, Row, Screen, SectionTitle, inputLook } from '../components/ui';
import { Select } from '../components/Select';
import { useLeaveGuard } from '../components/LeaveGuard';
import { CoursePicker } from '../components/CoursePicker';
import { useCourseChoice } from '../courseOptions';
import { errorText } from '../errors';
import { useOneAtATime } from '../oneAtATime';
import { pickSheet } from '../sheetFile';
import {
  checkStudentImport,
  importStudentsFor,
  importUnfinished,
  mergeResults,
  planImport,
  reconcileLostAnswer,
  runImport,
  type ImportPlan,
  type NameChoice,
} from '../studentImport';
import { getTheme, spacing } from '../theme';

const t = getTheme();

const students = (n: number) => `${n} ${n === 1 ? 'student' : 'students'}`;

/**
 * Students from a spreadsheet: choose the file, see what was read and put it
 * right, have every address checked against the accounts there are, answer
 * what that asks, choose the courses, import. NOTHING IS WRITTEN BEFORE THE
 * LAST BUTTON. Reached on the web only, like every way of making an account.
 */
export function ImportStudentsScreen({ isAdmin, uid, onDone }: { isAdmin: boolean; uid: string; onDone: () => void }) {
  const [file, setFile] = useState<{ name: string; sheet: ImportSheet } | null>(null);
  const [columns, setColumns] = useState<ImportColumns>({ name: null, email: null });
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [choices, setChoices] = useState<ReadonlyMap<number, NameChoice>>(() => new Map());
  /** What every run of this import has done so far; null before the first. */
  const [results, setResults] = useState<ImportResult[] | null>(null);
  /** The run on screen: how far it is, of how many, into which courses; null on the steps before it. */
  const [progress, setProgress] = useState<{ done: number; of: number; courseIds: string[] } | null>(null);
  /**
   * The names of the courses runs have used, as they were when first asked
   * for: an archived course leaves the form's list, and a retained result
   * (Try again, Change the import) must still show the name, never its id.
   */
  const [courseNames, setCourseNames] = useState<Record<string, string>>({});
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { active, run } = useOneAtATime();
  const courses = useCourseChoice(isAdmin, uid);
  const gone = useRef(false);
  /**
   * Every address any check of this import found without an account. A run
   * whose answer was lost made some of them; checked again, by Change the
   * import, they have accounts, and only this says they are the import's own.
   */
  const everFresh = useRef(new Set<string>());
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  const act = (key: string, fn: () => Promise<void>) =>
    void run(key, async () => {
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(errorText(e));
      }
    });

  const guard = useLeaveGuard({
    when: active === 'import' || (file !== null && !finished),
    prompt:
      active === 'import'
        ? {
            title: 'The import is still running',
            message: 'Leave now and it stops after the students on their way. Importing the same file again finishes it.',
            stay: 'Stay',
            leave: 'Leave',
          }
        : {
            title: 'Leave this import?',
            message: results?.length
              ? `${students(results.length)} ${results.length === 1 ? 'is' : 'are'} done. Importing the same file again finishes the rest.`
              : 'Nothing has been imported yet.',
            stay: 'Stay',
            leave: 'Leave',
          },
  });

  const choose = () =>
    act('file', async () => {
      const picked = await pickSheet();
      if (!picked) return;
      const sheet = toImportSheet(picked.grid);
      if (sheet.rows.length === 0) throw new Error('There are no rows in that file.');
      const guess = guessColumns(sheet);
      const read = rowsOf(sheet, guess);
      setFile({ name: picked.name, sheet });
      setColumns(guess);
      setRows(read);
      setPlan(null);
      setResults(null);
      setProgress(null);
      setCourseNames({});
      everFresh.current = new Set();
      courses.set([]);
      setFinished(false);
    });

  const reread = (next: ImportColumns) => {
    if (!file) return;
    try {
      setRows(rowsOf(file.sheet, next));
      setColumns(next);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const problems = useMemo(() => importProblems(rows), [rows]);
  const good = rows.filter((r) => !problems.has(r.line));
  const shouted = rows.filter((r) => isShouted(r.name));
  const toSend = plan ? importStudentsFor(plan, choices) : null;

  /** Asks the server about every address. After a run too: who has an account, and under what name, is what it changed. */
  const check = (then?: () => void) =>
    act('check', async () => {
      const accounts = await checkStudentImport(good.map((r) => cleanEmail(r.email)));
      setPlan(planImport(good, accounts));
      setChoices(new Map());
      then?.();
    });

  /**
   * INTO THE COURSES GIVEN, which Try again takes from the run it repeats: one
   * archived meanwhile has left the form's choice, and read from there the
   * rest were imported into no course at all. Repeated, it is refused again.
   * The names are kept across runs for the same reason: the summary must not
   * show a course's document id once the course has left the list, however
   * many runs or Change the import steps the results have passed through.
   */
  const start = (courseIds: string[]) =>
    act('import', async () => {
      if (!toSend) return;
      // Outcomes belong to the rows this import still lists: a row removed or
      // changed by Change the import cannot keep an old problem alive for ever.
      const wanted = new Set(toSend.map((s) => cleanEmail(s.email)));
      const before = (results ?? []).filter((r) => wanted.has(cleanEmail(r.email)));
      if (results && before.length !== results.length) setResults(before);
      const names = { ...courseNames };
      for (const id of courseIds) {
        if (names[id]) continue;
        const c = courses.options.find((x) => x.id === id);
        if (c) names[id] = `${c.name} (${c.cohortName})`;
      }
      setCourseNames(names);
      for (const r of plan?.fresh ?? []) everFresh.current.add(cleanEmail(r.email));
      let latest = before;
      // This run's progress: Try again sends every row again, and starts at none.
      setProgress({ done: 0, of: toSend.length, courseIds });
      await runImport(
        toSend,
        courseIds,
        (now) => {
          latest = mergeResults(before, results === null ? now : reconcileLostAnswer(now, before, everFresh.current, courseIds));
          setResults(latest);
          setProgress({ done: now.length, of: toSend.length, courseIds });
        },
        () => gone.current,
      );
      // A row the server could not finish keeps the list open for Try again or
      // Change the import; Done is only for a run with nothing left to put right.
      setFinished(!importUnfinished(latest));
    });

  return (
    <Screen
      title="Import students"
      subtitle="From a spreadsheet, .xlsx or .csv"
      parent={{ label: 'People', testID: 'up-to-people', onPress: onDone }}
      width="list"
    >
      {guard.element}
      {progress !== null ? (
        <Results
          results={results ?? []}
          progress={progress}
          running={active === 'import'}
          finished={finished}
          courseName={(id) => courseNames[id] ?? id}
        />
      ) : file === null ? (
        <Card>
          <Text style={styles.words}>
            The file needs a full name and an email address for each student. Other columns are ignored. You check everything, and choose
            their courses, before anything is made.
          </Text>
          <Button testID="import-choose" label="Choose a file" hug busy={active === 'file'} onPress={choose} />
        </Card>
      ) : plan === null ? (
        <>
          <Columns file={file} columns={columns} onChange={reread} onAnother={choose} busy={active !== null} />
          <SectionTitle>
            {problems.size > 0 ? `${students(good.length)}, and ${problems.size} with a problem` : students(good.length)}
          </SectionTitle>
          {problems.size > 0 ? (
            <Notice tone="info">Rows with a problem are left out unless you put them right here.</Notice>
          ) : null}
          {shouted.length > 0 ? (
            <View style={styles.spaced}>
              <Button
                testID="import-capitals"
                label={`Fix the capitals in ${shouted.length} ${shouted.length === 1 ? 'name' : 'names'}`}
                variant="quiet"
                hug
                disabled={active !== null}
                onPress={() => setRows((all) => all.map((r) => (isShouted(r.name) ? { ...r, name: titleCaseName(r.name) } : r)))}
              />
            </View>
          ) : null}
          <Card>
            {rows.length === 0 ? <Empty>Choose which columns hold the names and the email addresses.</Empty> : null}
            {rows.map((r) => (
              <PreviewRow
                key={r.line}
                row={r}
                problem={problems.get(r.line) ?? null}
                busy={active !== null}
                onChange={(next) => setRows((all) => all.map((x) => (x.line === r.line ? next : x)))}
                onRemove={() => setRows((all) => all.filter((x) => x.line !== r.line))}
              />
            ))}
          </Card>
          <Button
            testID="import-check"
            label={`Continue with ${students(good.length)}`}
            busy={active === 'check'}
            disabled={good.length === 0}
            onPress={() => check()}
          />
        </>
      ) : (
        <>
          <SectionTitle>What will happen</SectionTitle>
          <Card>
            <Text testID="import-fresh" style={styles.words}>
              {plan.fresh.length === 0
                ? 'No new accounts: everyone here has one.'
                : `${students(plan.fresh.length)} ${plan.fresh.length === 1 ? 'gets' : 'get'} a new account, and an email to set a password.`}
            </Text>
            {plan.known.length + plan.renames.length > 0 ? (
              <Text testID="import-known" style={styles.words}>
                {students(plan.known.length + plan.renames.length)} already {plan.known.length + plan.renames.length === 1 ? 'has' : 'have'} an
                account, which is used as it is.
              </Text>
            ) : null}
            {plan.refused.map(({ row, reason }) => (
              <Text key={row.line} style={[styles.words, styles.problem]}>{`${row.name} (${cleanEmail(row.email)}) is left out. ${reason}`}</Text>
            ))}
          </Card>

          {plan.renames.length > 0 ? (
            <Renames renames={plan.renames} choices={choices} onChange={setChoices} busy={active !== null} />
          ) : null}

          <SectionTitle>Enrol them in</SectionTitle>
          <Card>
            {!courses.ready ? (
              <Empty>Checking the courses you can enrol into…</Empty>
            ) : courses.options.length === 0 ? (
              <>
                <Empty>No course is running that you can enrol into.</Empty>
                {courses.lost ? <CoursePicker choice={courses} /> : null}
              </>
            ) : (
              <>
                <CoursePicker choice={courses} />
                <Text style={styles.meta}>
                  {courses.ids.length === 0
                    ? 'None chosen: they get accounts and no course.'
                    : `All of them join ${courses.ids.length === 1 ? 'this course' : `these ${courses.ids.length} courses`}. Anyone already in one stays in it.`}
                </Text>
              </>
            )}
          </Card>

          {toSend === null ? <Text style={styles.meta}>Answer each name above first.</Text> : null}
          <Row>
            <Button
              testID="import-start"
              label={`Import ${students(toSend?.length ?? good.length - plan.refused.length)}`}
              busy={active === 'import'}
              disabled={toSend === null || toSend.length === 0 || !courses.ready}
              onPress={() => start(courses.ids)}
            />
            <Button testID="import-back" label="Back to the list" variant="quiet" disabled={active !== null} onPress={() => setPlan(null)} />
          </Row>
        </>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {progress !== null && active !== 'import' ? (
        <Row>
          {finished ? (
            <Button testID="import-done" label="Done" onPress={onDone} />
          ) : (
            <>
              <Button testID="import-resume" label="Try again" onPress={() => start(progress.courseIds)} />
              {/* What the server refused, a course archived meanwhile say, is
                  put right there; trying again would only be refused again. */}
              <Button testID="import-change" label="Change the import" variant="quiet" busy={active === 'check'} onPress={() => check(() => setProgress(null))} />
            </>
          )}
        </Row>
      ) : null}
    </Screen>
  );
}

/** The students a sheet lists under these columns: what is counted against the most an import takes. */
function rowsOf(sheet: ImportSheet, columns: ImportColumns): ImportRow[] {
  const rows = importRows(sheet, columns);
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new Error(`That file lists ${rows.length} students. An import takes ${MAX_IMPORT_ROWS} at most; split it in two.`);
  }
  return rows;
}

/** Which columns the names and the addresses are read from. The guess is already made; this corrects it. */
function Columns({
  file,
  columns,
  onChange,
  onAnother,
  busy,
}: {
  file: { name: string; sheet: ImportSheet };
  columns: ImportColumns;
  onChange: (columns: ImportColumns) => void;
  onAnother: () => void;
  busy: boolean;
}) {
  const { headers } = file.sheet;
  const none = { value: '', label: 'Choose a column' };
  const single = headers.map((h, i) => ({ value: String(i), label: h }));
  // A first and a last name in two columns: the pair guessed, offered whole,
  // and any other pair built by choosing the two.
  const [first, last] = Array.isArray(columns.name) ? (columns.name as [number, number]) : [null, null];
  const two = first !== null && last !== null;
  return (
    <Card>
      <Text style={styles.words}>{`${file.name}: ${file.sheet.rows.length} ${file.sheet.rows.length === 1 ? 'row' : 'rows'}.`}</Text>
      <Text style={inputLook.label}>{two ? 'First name' : 'Full name'}</Text>
      <Select
        testID="import-name-column"
        label={two ? 'First name column' : 'Full name column'}
        value={two ? String(first) : columns.name === null ? '' : String(columns.name)}
        options={[none, ...single]}
        disabled={busy}
        onChange={(v) => onChange({ ...columns, name: v === '' ? null : two ? [Number(v), last] : Number(v) })}
      />
      {two ? (
        <>
          <Text style={inputLook.label}>Last name</Text>
          <Select
            testID="import-last-column"
            label="Last name column"
            value={String(last)}
            options={single}
            disabled={busy}
            onChange={(v) => onChange({ ...columns, name: [first, Number(v)] })}
          />
        </>
      ) : null}
      {headers.length > 1 ? (
        <View style={styles.spaced}>
          <Button
            testID="import-name-split"
            label={two ? 'The full name is in one column' : 'The name is in two columns'}
            variant="quiet"
            hug
            disabled={busy}
            onPress={() => {
              if (two) {
                // Collapsing two columns cannot keep both names: have staff choose the one column.
                onChange({ ...columns, name: null });
                return;
              }
              const at = typeof columns.name === 'number' ? columns.name : 0;
              const pair: [number, number] = at >= headers.length - 1 ? [headers.length - 2, headers.length - 1] : [at, at + 1];
              onChange({ ...columns, name: pair });
            }}
          />
        </View>
      ) : null}
      <Text style={inputLook.label}>Email address</Text>
      <Select
        testID="import-email-column"
        label="Email address column"
        value={columns.email === null ? '' : String(columns.email)}
        options={[none, ...single]}
        disabled={busy}
        onChange={(v) => onChange({ ...columns, email: v === '' ? null : Number(v) })}
      />
      <Text style={styles.meta}>Changing a column reads the file again, and undoes changes made below.</Text>
      <View style={styles.spaced}>
        <Button testID="import-another" label="Choose another file" variant="quiet" hug disabled={busy} onPress={onAnother} />
      </View>
    </Card>
  );
}

/** One student as read, to put right: both are fields, and what is wrong is under them. */
function PreviewRow({
  row,
  problem,
  busy,
  onChange,
  onRemove,
}: {
  row: ImportRow;
  problem: string | null;
  busy: boolean;
  onChange: (row: ImportRow) => void;
  onRemove: () => void;
}) {
  return (
    <View testID={`import-row-${row.line}`} style={styles.previewRow}>
      <View style={styles.previewFields}>
        <Text style={styles.line}>{row.line}</Text>
        <View style={styles.grow}>
          <View style={styles.inputs}>
            <TextInput
              testID={`import-name-${row.line}`}
              accessibilityLabel={`Name in row ${row.line}`}
              value={row.name}
              editable={!busy}
              onChangeText={(name) => onChange({ ...row, name })}
              autoCorrect={false}
              placeholder="Full name"
              placeholderTextColor={t.text.muted}
              style={[inputLook.box, styles.input]}
            />
            <TextInput
              testID={`import-email-${row.line}`}
              accessibilityLabel={`Email address in row ${row.line}`}
              value={row.email}
              editable={!busy}
              onChangeText={(email) => onChange({ ...row, email })}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="Email address"
              placeholderTextColor={t.text.muted}
              style={[inputLook.box, styles.input]}
            />
          </View>
          {problem ? (
            <Text testID={`import-problem-${row.line}`} style={styles.problem}>
              {problem}
            </Text>
          ) : null}
        </View>
        <IconButton testID={`import-remove-${row.line}`} icon="close" bare label={`Leave out row ${row.line}`} disabled={busy} onPress={onRemove} />
      </View>
    </View>
  );
}

/** The addresses whose account has another name, each with its question, and one answer for all of them. */
function Renames({
  renames,
  choices,
  onChange,
  busy,
}: {
  renames: ImportPlan['renames'];
  choices: ReadonlyMap<number, NameChoice>;
  onChange: (choices: ReadonlyMap<number, NameChoice>) => void;
  busy: boolean;
}) {
  const set = (line: number, choice: NameChoice) => onChange(new Map(choices).set(line, choice));
  const all = (choice: (r: ImportPlan['renames'][number]) => NameChoice) => onChange(new Map(renames.map((r) => [r.row.line, choice(r)])));
  return (
    <>
      <SectionTitle>Names that differ ({renames.length})</SectionTitle>
      <Card>
        <Text style={styles.words}>These email addresses already have an account, under another name. Which name is right?</Text>
        {renames.length > 1 ? (
          <Row>
            <Button
              testID="import-keep-all"
              label="Keep every account’s name"
              variant="secondary"
              disabled={busy}
              onPress={() => all(() => ({ keep: true }))}
            />
            <Button
              testID="import-update-all"
              label="Use every name in the file"
              variant="secondary"
              disabled={busy}
              onPress={() => all((r) => ({ keep: false, name: r.row.name }))}
            />
          </Row>
        ) : null}
        {renames.map(({ row, current }) => {
          const choice = choices.get(row.line);
          const email = cleanEmail(row.email);
          return (
            <View key={row.line} testID={`import-rename-${email}`} style={styles.rename}>
              <Text style={styles.meta}>{email}</Text>
              <Choice
                testID={`import-keep-${email}`}
                label={`Keep ${current}`}
                on={choice?.keep === true}
                disabled={busy}
                onPress={() => set(row.line, { keep: true })}
              />
              <Choice
                testID={`import-update-${email}`}
                label="Change it to"
                on={choice?.keep === false}
                disabled={busy}
                onPress={() => set(row.line, { keep: false, name: row.name })}
              />
              <TextInput
                testID={`import-new-name-${email}`}
                accessibilityLabel={`New name for ${email}`}
                value={choice?.keep === false ? choice.name : row.name}
                editable={!busy}
                // Typing a name is choosing it.
                onChangeText={(name) => set(row.line, { keep: false, name })}
                maxLength={MAX_STUDENT_NAME}
                autoCorrect={false}
                style={[inputLook.box, styles.newName, choice?.keep === true ? styles.unused : null]}
              />
            </View>
          );
        })}
      </Card>
    </>
  );
}

function Choice({
  label,
  on,
  onPress,
  disabled = false,
  testID,
}: {
  label: string;
  on: boolean;
  onPress: () => void;
  disabled?: boolean;
  testID: string;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      aria-checked={on}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={[styles.course, disabled ? styles.unused : null]}
    >
      <View style={[styles.tick, styles.round, on ? styles.tickOn : null]} />
      <Text style={styles.name}>{label}</Text>
    </Pressable>
  );
}

/** What has been done so far, then what was; anyone with something left undone by name. */
function Results({
  results,
  progress: { done, of },
  running,
  finished,
  courseName,
}: {
  results: ImportResult[];
  progress: { done: number; of: number };
  running: boolean;
  finished: boolean;
  courseName: (id: string) => string;
}) {
  const created = results.filter((r) => r.created).length;
  const renamed = results.filter((r) => r.renamed).length;
  const enrolled = new Map<string, number>();
  for (const r of results) for (const id of r.enrolled) enrolled.set(id, (enrolled.get(id) ?? 0) + 1);
  const unsent = results.filter((r) => r.emailSent === false);
  // Created in a batch whose answer was lost, so whether its link went is unknown.
  const unconfirmed = results.filter((r) => r.created && r.emailSent === null);
  const problems = results.filter((r) => r.problem !== null);
  return (
    <>
      <SectionTitle>
        {running
          ? `Importing ${students(of)}`
          : finished
            ? 'Imported'
            : done === of
              ? 'Stopped with rows to put right'
              : `Stopped at ${done} of ${of}`}
      </SectionTitle>
      {/* WORKING, AND HOW FAR. Each student is an account, an email and an
          enrolment, ten at a time, and ten take a while: a summary reading
          "0 new accounts made" until the first ten were done looked like an
          import that had done nothing. */}
      {running ? (
        <Card>
          <View testID="import-working" style={styles.working}>
            <ActivityIndicator color={t.accent.base} />
            <Text style={[styles.words, styles.grow, styles.flush]}>
              {`Making accounts, sending their emails and enrolling them: ${done} of ${of} done. Keep this page open until it finishes.`}
            </Text>
          </View>
          <View style={styles.track}>
            <View style={[styles.bar, { width: `${Math.round((100 * done) / Math.max(of, 1))}%` }]} />
          </View>
        </Card>
      ) : null}
      {results.length === 0 ? null : (
      <Card>
        <Text testID="import-created" style={styles.words}>{`${created} new ${created === 1 ? 'account' : 'accounts'} made.`}</Text>
        {renamed ? <Text style={styles.words}>{`${renamed} ${renamed === 1 ? 'name' : 'names'} changed.`}</Text> : null}
        {[...enrolled].map(([id, n]) => (
          <Text key={id} style={styles.words}>{`${students(n)} added to ${courseName(id)}.`}</Text>
        ))}
        {unsent.length > 0 ? (
          <Text style={[styles.words, styles.problem]}>
            {`The set-password email did not go to ${unsent.map((r) => r.email).join(', ')}. Open their page and use Resend password link.`}
          </Text>
        ) : null}
        {unconfirmed.length > 0 ? (
          <Text testID="import-unconfirmed" style={styles.words}>
            {`The set-password email could not be confirmed for ${unconfirmed.map((r) => r.email).join(', ')}. Open their page to resend it if they did not get it.`}
          </Text>
        ) : null}
        {problems.map((r) => (
          <Text key={r.email} style={[styles.words, styles.problem]}>{`${r.email}: ${r.problem}`}</Text>
        ))}
      </Card>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  words: { fontSize: 15, lineHeight: 22, color: t.text.primary, marginBottom: spacing(2) },
  meta: { fontSize: 13, lineHeight: 19, color: t.text.secondary },
  name: { fontSize: 15, color: t.text.primary },
  problem: { fontSize: 13, color: t.text.danger },
  previewRow: { paddingVertical: spacing(1) },
  previewFields: { flexDirection: 'row', alignItems: 'center', gap: spacing(2) },
  line: { width: 28, fontSize: 13, color: t.text.secondary, textAlign: 'right' },
  grow: { flex: 1, minWidth: 0 },
  // Side by side where both fit, one over the other where they do not.
  inputs: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing(1) },
  input: { flexGrow: 1, flexBasis: 200, minWidth: 0, paddingVertical: spacing(2) },
  newName: { paddingVertical: spacing(2) },
  unused: { opacity: 0.5 },
  spaced: { paddingVertical: spacing(2) },
  working: { flexDirection: 'row', alignItems: 'center', gap: spacing(3) },
  flush: { marginBottom: 0 },
  track: { height: 6, borderRadius: 3, backgroundColor: t.border.subtle, marginTop: spacing(3), overflow: 'hidden' },
  bar: { height: 6, backgroundColor: t.accent.base },
  rename: { paddingTop: spacing(3) },
  course: { flexDirection: 'row', alignItems: 'center', gap: spacing(3), minHeight: 44 },
  tick: {
    width: 22,
    height: 22,
    borderRadius: 5,
    borderWidth: 2,
    borderColor: t.border.strong,
    backgroundColor: t.bg.raised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  round: { borderRadius: 11 },
  tickOn: { backgroundColor: t.accent.base, borderColor: t.accent.base },
});
