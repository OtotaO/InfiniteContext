/** What every example needs first: the .env file and an OpenAI client. */

import 'dotenv/config';
import { OpenAI } from '../src/index.js';

/** Create the client, or explain what is missing and stop. */
export function openaiClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error('This example needs an OpenAI API key for embeddings and summaries.');
    console.error('Set OPENAI_API_KEY in the environment or in a .env file, then run it again.');
    process.exit(1);
  }
  return new OpenAI({ apiKey });
}

/** Run an example; a failure ends with a non-zero exit code. */
export function runExample(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error('The example failed:', error);
    process.exitCode = 1;
  });
}
