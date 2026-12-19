import { StyleSheet, View } from 'react-native';
import { RichText } from '@sabeel-institute/app-kit/rich-text/ui/display';
import { INSTITUTE_TIMEZONE, todayInZone, unbreakableDate } from '@sabeel/shared';
import { Attachments } from '../components/Attachments';
import { Card, Empty, IconButton, Screen } from '../components/ui';
import type { HandoutRow } from '../handouts';
import type { CourseRow } from '../structure';
import { useMayEdit } from '../courseAccess';
import { spacing } from '../theme';

/**
 * One handout, to read: the same page for the class's students and its
 * teachers, the class's own with a pencil on it. An archived class's are closed to its
 * students; the server withholds them too.
 */
export function HandoutScreen({
  cls,
  handout,
  onOpenCourse,
  onEdit,
}: {
  cls: CourseRow;
  handout: HandoutRow;
  onOpenCourse: () => void;
  /** Staff only. */
  onEdit?: () => void;
}) {
  const mayEdit = useMayEdit(cls);
  const subtitle = `Posted ${unbreakableDate(todayInZone(INSTITUTE_TIMEZONE, handout.createdAt))}`;
  if (!onEdit && !cls.effectiveActive) {
    return (
      <Screen
        title={handout.title}
        subtitle={subtitle}
        parent={{ label: cls.name, testID: 'up-to-course-from-handout', onPress: onOpenCourse }}
        width="read"
      >
        <Empty>This handout is not available: the class is archived.</Empty>
      </Screen>
    );
  }
  const hasFiles = Object.keys(handout.files).length > 0;
  return (
    <Screen
      title={handout.title}
      subtitle={subtitle}
      parent={{ label: cls.name, testID: 'up-to-course-from-handout', onPress: onOpenCourse }}
      width="read"
      actions={
        onEdit && mayEdit && cls.effectiveActive ? <IconButton testID="handout-edit" icon="edit" label="Edit this handout" bare onPress={onEdit} /> : undefined
      }
    >
      <Card>
        {handout.body ? <RichText markdown={handout.body} /> : null}
        {hasFiles ? (
          <View style={handout.body ? styles.files : null}>
            <Attachments target="handout" itemId={handout.id} files={handout.files} editable={false} />
          </View>
        ) : null}
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({ files: { marginTop: spacing(3) } });
