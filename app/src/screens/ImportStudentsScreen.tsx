import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  MAX_IMPORT_ROWS,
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
import { useCourseOptions, type CourseOption } from '../courseOptions';
import { errorText } from '../errors';
import { useOneAtATime } from '../oneAtATime';
import { pickSheet } from '../sheetFile';
import { checkStudentImport, importStudentsFor, planImport, runImport, type ImportPlan, type NameChoice } from '../studentImport';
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
  const [courseIds, setCourseIds] = useState<ReadonlySet<string>>(() => new Set());
  const [results, setResults] = useState<ImportResult[] | null>(null);
  const [sending, setSending] = useState(0);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { active, run } = useOneAtATime();
  const courseOptions = useCourseOptions(isAdmin, uid);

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
        : { title: 'Leave this import?', message: 'Nothing has been imported yet.', stay: 'Stay', leave: 'Leave' },
  });

  const choose = () =>
    act('file', async () => {
      const picked = await pickSheet();
      if (!picked) return;
      const sheet = toImportSheet(picked.grid);
      if (sheet.rows.length === 0) throw new Error('There are no rows in that file.');
      if (sheet.rows.length > MAX_IMPORT_ROWS) {
        throw new Error(`That file has ${sheet.rows.length} rows. An import takes ${MAX_IMPORT_ROWS} at most; split it in two.`);
      }
      const guess = guessColumns(sheet);
      setFile({ name: picked.name, sheet });
      setColumns(guess);
      setRows(importRows(sheet, guess));
      setPlan(null);
      setResults(null);
      setFinished(false);
    });

  const reread = (next: ImportColumns) => {
    if (!file) return;
    setColumns(next);
    setRows(importRows(file.sheet, next));
  };

  const problems = useMemo(() => importProblems(rows), [rows]);
  const good = rows.filter((r) => !problems.has(r.line));
  const shouted = rows.filter((r) => isShouted(r.name));
  const toSend = plan ? importStudentsFor(plan, choices) : null;

  const start = () =>
    act('import', async () => {
      if (!toSend) return;
      setSending(toSend.length);
      setResults([]);
      await runImport(toSend, [...courseIds], setResults);
      setFinished(true);
    });

  return (
    <Screen
      title="Import students"
      subtitle="From a spreadsheet, .xlsx or .csv"
      parent={{ label: 'People', testID: 'up-to-people', onPress: onDone }}
      width="list"
    >
      {guard.element}
      {results !== null ? (
        <Results
          results={results}
          total={sending}
          running={active === 'import'}
          courseName={(id) => {
            const c = courseOptions.find((x) => x.id === id);
            return c ? `${c.name} (${c.cohortName})` : id;
          }}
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
            onPress={() =>
              act('check', async () => {
                const accounts = await checkStudentImport(good.map((r) => cleanEmail(r.email)));
                setPlan(planImport(good, accounts));
                setChoices(new Map());
              })
            }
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
            <Renames renames={plan.renames} choices={choices} onChange={setChoices} />
          ) : null}

          <SectionTitle>Enrol them in</SectionTitle>
          <CoursesToJoin options={courseOptions} chosen={courseIds} onChange={setCourseIds} />

          {toSend === null ? <Text style={styles.meta}>Answer each name above first.</Text> : null}
          <Row>
            <Button
              testID="import-start"
              label={`Import ${students(toSend?.length ?? good.length - plan.refused.length)}`}
              busy={active === 'import'}
              disabled={toSend === null || toSend.length === 0}
              onPress={start}
            />
            <Button testID="import-back" label="Back to the list" variant="quiet" disabled={active !== null} onPress={() => setPlan(null)} />
          </Row>
        </>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {results !== null && active !== 'import' ? (
        <Row>
          {finished ? (
            <Button testID="import-done" label="Done" onPress={onDone} />
          ) : (
            <Button testID="import-resume" label="Try again" onPress={start} />
          )}
        </Row>
      ) : null}
    </Screen>
  );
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
        onChange={(v) => v && onChange({ ...columns, name: two ? [Number(v), last] : Number(v) })}
      />
      {two ? (
        <>
          <Text style={inputLook.label}>Last name</Text>
          <Select
            testID="import-last-column"
            label="Last name column"
            value={String(last)}
            options={single}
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
            onPress={() =>
              onChange({
                ...columns,
                name: two ? first : [Number(columns.name ?? 0), Math.min(Number(columns.name ?? 0) + 1, headers.length - 1)],
              })
            }
          />
        </View>
      ) : null}
      <Text style={inputLook.label}>Email address</Text>
      <Select
        testID="import-email-column"
        label="Email address column"
        value={columns.email === null ? '' : String(columns.email)}
        options={[none, ...single]}
        onChange={(v) => v && onChange({ ...columns, email: Number(v) })}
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
  onChange,
  onRemove,
}: {
  row: ImportRow;
  problem: string | null;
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
        <IconButton testID={`import-remove-${row.line}`} icon="close" bare label={`Leave out row ${row.line}`} onPress={onRemove} />
      </View>
    </View>
  );
}

/** The addresses whose account has another name, each with its question, and one answer for all of them. */
function Renames({
  renames,
  choices,
  onChange,
}: {
  renames: ImportPlan['renames'];
  choices: ReadonlyMap<number, NameChoice>;
  onChange: (choices: ReadonlyMap<number, NameChoice>) => void;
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
            <Button testID="import-keep-all" label="Keep every account’s name" variant="secondary" onPress={() => all(() => ({ keep: true }))} />
            <Button
              testID="import-update-all"
              label="Use every name in the file"
              variant="secondary"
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
                onPress={() => set(row.line, { keep: true })}
              />
              <Choice
                testID={`import-update-${email}`}
                label="Change it to"
                on={choice?.keep === false}
                onPress={() => set(row.line, { keep: false, name: row.name })}
              />
              <TextInput
                testID={`import-new-name-${email}`}
                accessibilityLabel={`New name for ${email}`}
                value={choice?.keep === false ? choice.name : row.name}
                // Typing a name is choosing it.
                onChangeText={(name) => set(row.line, { keep: false, name })}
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

/**
 * The courses everyone on the list joins, each added by its cohort and then its
 * name: two cohorts often teach a course of the same name, so a flat list of
 * them all would offer the same words twice. What is chosen stays listed, with
 * its cohort, whichever cohort is being looked through.
 */
function CoursesToJoin({
  options,
  chosen,
  onChange,
}: {
  options: CourseOption[];
  chosen: ReadonlySet<string>;
  onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const [picked, setPicked] = useState('');
  const cohorts = [...new Map(options.map((c) => [c.cohortId, c.cohortName]))].map(([value, label]) => ({ value, label }));
  const cohortId = cohorts.length === 1 ? cohorts[0].value : picked;
  const joining = options.filter((c) => chosen.has(c.id));
  const left = options.filter((c) => c.cohortId === cohortId && !chosen.has(c.id));
  if (options.length === 0) {
    return (
      <Card>
        <Empty>No course is running that you can enrol into.</Empty>
      </Card>
    );
  }
  return (
    <Card>
      {joining.map((c) => (
        <View key={c.id} testID={`import-joining-${c.name}`} style={styles.course}>
          <View style={styles.grow}>
            <Text style={styles.name}>{c.name}</Text>
            <Text style={styles.meta}>{c.cohortName}</Text>
          </View>
          <IconButton
            testID={`import-not-joining-${c.name}`}
            icon="close"
            bare
            label={`Do not enrol them in ${c.name}, ${c.cohortName}`}
            onPress={() => onChange(new Set([...chosen].filter((id) => id !== c.id)))}
          />
        </View>
      ))}
      <Text style={styles.meta}>
        {joining.length === 0
          ? 'None chosen: they get accounts and no course.'
          : `All of them join ${joining.length === 1 ? 'this course' : `these ${joining.length} courses`}. Anyone already in one stays in it.`}
      </Text>
      <Text style={inputLook.label}>Cohort</Text>
      <Select
        testID="import-cohort"
        label="Cohort"
        value={cohortId}
        options={cohorts.length === 1 ? cohorts : [{ value: '', label: 'Choose a cohort' }, ...cohorts]}
        onChange={setPicked}
      />
      <Text style={inputLook.label}>{joining.length === 0 ? 'Course' : 'Add another course'}</Text>
      <Select
        testID="import-add-course"
        label="Course"
        // Choosing one adds it to the list above, and this is ready for the next.
        value=""
        disabled={left.length === 0}
        options={[
          { value: '', label: !cohortId ? 'Choose a cohort first' : left.length === 0 ? 'Every course in it is chosen' : 'Choose a course' },
          ...left.map((c) => ({ value: c.id, label: c.name })),
        ]}
        onChange={(id) => id && onChange(new Set([...chosen, id]))}
      />
    </Card>
  );
}

function Choice({ label, on, onPress, testID }: { label: string; on: boolean; onPress: () => void; testID: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="radio" aria-checked={on} accessibilityLabel={label} onPress={onPress} style={styles.course}>
      <View style={[styles.tick, styles.round, on ? styles.tickOn : null]} />
      <Text style={styles.name}>{label}</Text>
    </Pressable>
  );
}

/** What has been done so far, then what was; anyone with something left undone by name. */
function Results({
  results,
  total,
  running,
  courseName,
}: {
  results: ImportResult[];
  total: number;
  running: boolean;
  courseName: (id: string) => string;
}) {
  const created = results.filter((r) => r.created).length;
  const renamed = results.filter((r) => r.renamed).length;
  const enrolled = new Map<string, number>();
  for (const r of results) for (const id of r.enrolled) enrolled.set(id, (enrolled.get(id) ?? 0) + 1);
  const unsent = results.filter((r) => r.emailSent === false);
  const problems = results.filter((r) => r.problem !== null);
  return (
    <>
      <SectionTitle>{running ? `Importing: ${results.length} of ${total}` : results.length === total ? 'Imported' : `Stopped at ${results.length} of ${total}`}</SectionTitle>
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
        {problems.map((r) => (
          <Text key={r.email} style={[styles.words, styles.problem]}>{`${r.email}: ${r.problem}`}</Text>
        ))}
      </Card>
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
