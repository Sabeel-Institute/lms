import { useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { joinLinkProblem } from '@sabeel/shared';
import { Button, Field, IconButton, Notice } from './ui';
import { Sheet } from './Sheet';
import { COPY_WORD, copyText } from '../copyText';
import { errorText } from '../errors';
import { useOneAtATime } from '../oneAtATime';
import { editCourse, type CourseRow } from '../structure';
import { getTheme, spacing } from '../theme';
import { useMayEdit } from '../courseAccess';

const t = getTheme();

/**
 * Join class: the class's meeting link, opened by the phone or the browser as
 * any link is, so Zoom opens in Zoom. Nothing at all for a class with no link
 * or one that is archived.
 */
export function JoinClassButton({ cls }: { cls: CourseRow }) {
  const [error, setError] = useState<string | null>(null);
  const url = cls.joinUrl;
  if (!url || !cls.effectiveActive) return null;
  return (
    <View style={styles.join}>
      <Button
        testID="join-class"
        label="Join class"
        onPress={() => {
          setError(null);
          Linking.openURL(url).catch(() => setError('This device could not open the link.'));
        }}
      />
      {error ? <Notice tone="error">{error}</Notice> : null}
    </View>
  );
}

/**
 * The same button for staff, with the link's copy beside it; for the people
 * who run the class, its pencil too, and with none set, the way to add one.
 */
export function JoinClassSettings({ cls }: { cls: CourseRow }) {
  const mayEdit = useMayEdit(cls);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const { active, run } = useOneAtATime();
  if (!cls.effectiveActive) return null;
  const url = cls.joinUrl ?? '';
  if (!url && !mayEdit) return null;
  const trimmed = draft.trim();
  const problem = trimmed ? joinLinkProblem(trimmed) : null;
  const edit = () => {
    setDraft(url);
    setError(null);
    setCopied(null);
    setOpen(true);
  };
  const save = (joinUrl: string) =>
    void run('save', async () => {
      setError(null);
      try {
        await editCourse({ courseId: cls.id, joinUrl });
        setOpen(false);
      } catch (e) {
        setError(errorText(e));
      }
    });
  return (
    <>
      {url ? (
        <View style={styles.row}>
          <View style={styles.grow}>
            <JoinClassButton cls={cls} />
          </View>
          <IconButton
            testID="join-link-copy"
            icon="link"
            label={COPY_WORD}
            bare
            onPress={() =>
              void run('copy', async () => {
                setCopied(null);
                try {
                  setCopied(await copyText(url));
                } catch {
                  setCopied(mayEdit ? 'That did not work. Open the pencil to select the link.' : 'That did not work.');
                }
              })
            }
          />
          {mayEdit ? (
            <IconButton testID="join-link-edit" icon="edit" label="Edit the join link" bare onPress={edit} />
          ) : null}
        </View>
      ) : (
        <Button testID="join-link-add" label="Add a Join class link" variant="quiet" hug onPress={edit} />
      )}
      {copied ? <Text style={styles.hint}>{copied}</Text> : null}
      <Sheet visible={open} title="Join class link" onClose={() => setOpen(false)} closeLabel="Cancel">
        <Text style={styles.hint}>
          Students see a Join class button at the top of their class page. Paste the meeting’s whole link, passcode included.
        </Text>
        <Field testID="join-link" label="Link" value={draft} onChangeText={setDraft} placeholder="https://" autoCapitalize="none" />
        {problem ? <Text style={styles.problem}>{problem}</Text> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Button
          testID="join-link-save"
          label="Save"
          block
          busy={active === 'save'}
          disabled={!trimmed || problem !== null || trimmed === url}
          onPress={() => save(trimmed)}
        />
        {url ? (
          <Button testID="join-link-remove" label="Remove the link" variant="danger" block disabled={active !== null} onPress={() => save('')} />
        ) : null}
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  join: { marginBottom: spacing(3) },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing(1) },
  grow: { flex: 1, minWidth: 0 },
  hint: { fontSize: 13, lineHeight: 19, color: t.text.secondary },
  problem: { fontSize: 13, color: t.text.danger },
});
