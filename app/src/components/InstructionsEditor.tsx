import { StyleSheet, Text, View } from 'react-native';
import { LazyRichEditor } from './LazyRichEditor';
import { inputLook } from './ui';
import { spacing } from '../theme';

/**
 * Where a teacher writes an assignment's instructions or a handout's text: bold, italic, two
 * kinds of list and links, the Kanban app's editor. Stored as markdown in the
 * five-element vocabulary of `@sabeel/shared/richtext` and shown by
 * `RichText`, which works each paragraph's direction out from its words.
 *
 * `value` seeds the editor once; after that the editor owns the text.
 */
export function InstructionsEditor({
  testID,
  label,
  placeholder,
  value,
  onChange,
}: {
  testID: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (markdown: string) => void;
}) {
  return (
    <View style={styles.field}>
      <Text style={inputLook.label}>{label}</Text>
      <LazyRichEditor
        testID={testID}
        label={label}
        placeholder={placeholder}
        initialMarkdown={value}
        onChangeMarkdown={onChange}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  field: { marginTop: spacing(3) },
});
