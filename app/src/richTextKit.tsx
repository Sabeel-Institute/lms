import type { RichKit, RichSheetProps } from '@sabeel-institute/app-kit/rich-text/ui/display';
import { Sheet } from './components/Sheet';
import { Icon } from './icons';
import { getTheme } from './theme';

/**
 * What app-kit's rich text draws with: this app's theme, sheet and icon font
 * (which holds `RICH_ICONS`). Links open with the system's opener.
 */
function RichSheet(props: RichSheetProps) {
  return <Sheet {...props} closeLabel="Cancel" />;
}

export const RICH_KIT: RichKit = {
  theme: getTheme(),
  Sheet: RichSheet,
  Icon: (p) => <Icon {...p} />,
};
