import { Image, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { APP_NAME, APP_STORE_URL, PLAY_STORE_URL } from '@sabeel/shared';
import { getTheme, spacing } from '../theme';

const t = getTheme();

/**
 * The two stores' own badges, served from `app/public/store-badges/`, each
 * opening the app's page in its store. The App Store link is the only way to
 * the iPhone app: it is distributed unlisted, so a search finds nothing. The
 * badges are the stores' artwork as supplied (the Play one without its
 * transparent margin), drawn at one height.
 */
const BADGES = [
  {
    testID: 'store-app-store',
    label: 'Download on the App Store',
    url: APP_STORE_URL,
    image: '/store-badges/app-store.svg',
    aspect: 119.66407 / 40,
  },
  {
    testID: 'store-google-play',
    label: 'Get it on Google Play',
    url: PLAY_STORE_URL,
    image: '/store-badges/google-play.png',
    aspect: 564 / 168,
  },
] as const;

const HEIGHT = 44;

export function StoreLinks() {
  return (
    <View style={styles.block} testID="store-links">
      <Text style={styles.lede}>
        {APP_NAME} is also an app for iPhone and Android. It keeps playing a recording when you lock the screen or
        switch to something else.
      </Text>
      <View style={styles.badges}>
        {BADGES.map((b) => (
          <Pressable
            key={b.testID}
            testID={b.testID}
            accessibilityRole="link"
            accessibilityLabel={b.label}
            onPress={() => void Linking.openURL(b.url).catch(() => undefined)}
            style={({ pressed }) => (pressed ? styles.pressed : null)}
          >
            <Image source={{ uri: b.image }} style={{ height: HEIGHT, width: HEIGHT * b.aspect }} />
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { marginBottom: spacing(6) },
  lede: { fontSize: 15, color: t.text.secondary, marginBottom: spacing(3) },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing(3) },
  pressed: { opacity: 0.7 },
});
