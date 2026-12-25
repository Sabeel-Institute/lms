import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { MCP_URL } from '@sabeel/shared';
import { Card, IconButton, Screen, SectionTitle } from '../components/ui';
import { COPY_WORD, copyText } from '../copyText';
import { useOneAtATime } from '../oneAtATime';
import { getTheme, spacing } from '../theme';

const t = getTheme();

/** What each assistant asks for, in the order it asks. */
const STEPS: { name: string; steps: string[] }[] = [
  {
    name: 'Claude',
    steps: [
      'At claude.ai, open Plugins in the side panel.',
      'Click Add, then Add custom connector.',
      'Paste the address as the Server URL, and click Continue.',
      'Check the name, then click Add.',
      'Click Sign in with Google, and sign in with your oursabeel.com account.',
    ],
  },
  {
    name: 'ChatGPT',
    steps: [
      'At chatgpt.com, open Plugins in the side panel.',
      'Click Add, then Add custom MCP server.',
      'Name it Sabeel LMS, and paste the address under Connection.',
      'Tick I understand and want to continue, then click Create as a plugin.',
      'Click Continue to Sabeel LMS, then Sign in with Google, with your oursabeel.com account.',
    ],
  },
];

const ASK = [
  'What do I need to do this week?',
  'Who hasn’t handed in the assignment due Friday?',
  'Which sessions have no attendance or no recording, and is it on Zoom?',
  'How is Aminah doing in Arabic I? Has she ever signed in?',
  'Read what the class handed in and tell me what they found hard.',
];

/**
 * Help → Connecting an AI assistant: the MCP server's address and how Claude
 * and ChatGPT take it. For staff alone, on the website and in the phone apps:
 * students cannot connect one, and are never shown it. It offers nobody an
 * account, which the phone apps may not (docs/INVARIANTS.md): whoever reads this page
 * is signed in to one, and the address answers no one else.
 */
export function AssistantScreen() {
  const { run } = useOneAtATime();
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <Screen title="Connecting an AI assistant" width="read">
      <Text style={styles.text}>
        Claude, ChatGPT and other AI assistants can read the LMS for you and answer questions about your courses. An
        assistant signs in as you and sees what you see. It can change nothing.
      </Text>
      <Text style={styles.hint}>
        What it reads, students’ names and work included, goes to that assistant. Share its answers as carefully as the
        page they came from.
      </Text>

      <SectionTitle>The address</SectionTitle>
      <Card>
        <View style={styles.address}>
          <Text testID="mcp-url" selectable style={[styles.text, styles.grow]}>
            {MCP_URL}
          </Text>
          <IconButton
            testID="mcp-url-copy"
            icon="link"
            label={COPY_WORD}
            bare
            onPress={() =>
              void run('copy', async () => {
                setCopied(null);
                try {
                  setCopied(await copyText(MCP_URL));
                } catch {
                  setCopied('That did not work. Select the address instead.');
                }
              })
            }
          />
        </View>
      </Card>
      {copied ? <Text style={styles.hint}>{copied}</Text> : null}
      <Text style={styles.hint}>
        Set it up on a computer, at claude.ai or chatgpt.com. Any other assistant that takes an MCP server uses the same
        address.
      </Text>

      {STEPS.map(({ name, steps }) => (
        <View key={name}>
          <SectionTitle>{name}</SectionTitle>
          {steps.map((step, i) => (
            <View key={step} style={styles.step}>
              <Text style={[styles.text, styles.number]}>{i + 1}.</Text>
              <Text style={[styles.text, styles.grow]}>{step}</Text>
            </View>
          ))}
        </View>
      ))}

      <SectionTitle>What to ask</SectionTitle>
      {ASK.map((q) => (
        <Text key={q} style={[styles.text, styles.ask]}>
          “{q}”
        </Text>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  text: { fontSize: 15, lineHeight: 22, color: t.text.primary },
  hint: { fontSize: 14, lineHeight: 20, color: t.text.secondary, marginTop: spacing(2) },
  address: { flexDirection: 'row', alignItems: 'center', gap: spacing(2) },
  grow: { flex: 1, flexShrink: 1 },
  step: { flexDirection: 'row', gap: spacing(2), marginBottom: spacing(1) },
  number: { minWidth: 20, color: t.text.secondary },
  ask: { marginBottom: spacing(1) },
});
