/**
 * Models that watch the video itself. See docs/guides/watching-videos.md.
 *
 * Neutral code only: what needs ffmpeg arrives through `openMedia`, so the
 * same rungs run on Node, Workers and in the browser. On the last two only
 * Gemini can run, because it reads a YouTube link by itself.
 */
import { defineProvider, type Env, type VideoProvider } from '@vid2context/core';
import { chatVideoRungs } from './chat-video.ts';
import { geminiRungs } from './gemini.ts';

export { buildChatBody, clearVideoCatalog, isPrivateBase, rankFreeVideoModels } from './chat-video.ts';
export { answerText, buildGeminiBody, geminiError, windowsFor } from './gemini.ts';
export { offsetFor, parseAnswer, parseTime, readAnswer, type Watched, type Window } from './parse.ts';
export { kindsFor, watchPrompt, watchSchema } from './prompt.ts';
export { watchPieces } from './windows.ts';

const PROVIDER_ID = 'video-understanding';

const provider: VideoProvider = defineProvider({
  id: PROVIDER_ID,
  kind: 'video',
  name: 'Models that watch the video',
  runtimes: ['node', 'workers', 'browser'],
  rungs: (env: Env) => [...geminiRungs(env, PROVIDER_ID), ...chatVideoRungs(env, PROVIDER_ID)],
});

export default provider;
