/**
 * The films module ci-tools reads (`ci-tools.json` `films.module`): the help
 * films' scripts, for `npx sabeel-ci films lines|tts|asr`, which render and
 * check the narration. Recording and publishing are this repo's own
 * (`record.mjs`, `publish.mjs`) until they move to ci-tools as well.
 */
import { TUTORIALS } from './tutorials.mjs';

export default { films: TUTORIALS };
