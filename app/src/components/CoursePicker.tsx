import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { CourseChoice } from '../courseOptions';
import { Icon } from '../icons';
import { getTheme, spacing } from '../theme';

const t = getTheme();

/**
 * The courses to enrol into, none, one or several: what adding a student and
 * importing a sheet of them both ask. One list, each course with its cohort,
 * since two cohorts often teach a course of the same name. What is chosen
 * stands below as chips, under the list so that choosing moves no row.
 */
export function CoursePicker({ choice: { options, ids, lost, set } }: { choice: CourseChoice }) {
  const toggle = (id: string) => set(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
  const joining = options.filter((c) => ids.includes(c.id));
  return (
    <View>
      {options.map((c) => {
        const on = ids.includes(c.id);
        return (
          <Pressable
            key={c.id}
            testID={`enrol-in-${c.name}`}
            accessibilityRole="checkbox"
            aria-checked={on}
            accessibilityLabel={`Enrol in ${c.name}, ${c.cohortName}`}
            onPress={() => toggle(c.id)}
            style={styles.row}
          >
            <View style={[styles.tick, on ? styles.tickOn : null]}>
              {on ? <Icon name="check" size={16} color={t.accent.onAccent} /> : null}
            </View>
            <View style={styles.words}>
              <Text style={styles.name}>{c.name}</Text>
              <Text style={styles.cohort}>{c.cohortName}</Text>
            </View>
          </Pressable>
        );
      })}
      {lost ? <Text style={styles.cohort}>A course you ticked has left the list: it was archived, or you no longer teach it.</Text> : null}
      {joining.length > 0 ? (
        <View style={styles.chips}>
          {joining.map((c) => (
            <Pressable
              key={c.id}
              testID={`enrolling-in-${c.name}`}
              accessibilityRole="button"
              accessibilityLabel={`Do not enrol in ${c.name}, ${c.cohortName}`}
              onPress={() => toggle(c.id)}
              style={styles.chip}
            >
              <Text style={styles.chipText}>{`${c.name} · ${c.cohortName}`}</Text>
              <Icon name="close" size={16} color={t.accent.onAccent} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing(3), minHeight: 44, paddingVertical: spacing(1) },
  words: { flex: 1, minWidth: 0 },
  name: { fontSize: 15, color: t.text.primary },
  cohort: { fontSize: 13, color: t.text.secondary, marginTop: 1 },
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
  tickOn: { backgroundColor: t.accent.base, borderColor: t.accent.base },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing(2), paddingVertical: spacing(2) },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing(2),
    maxWidth: '100%',
    minHeight: 44,
    paddingVertical: spacing(2),
    paddingHorizontal: spacing(4),
    borderRadius: 22,
    backgroundColor: t.accent.base,
  },
  chipText: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: t.accent.onAccent },
});
