/** Real calls, one per service whose key is set: LIVE=1 npx vitest run providers/video-understanding/test/live.test.ts */
import { getVideoContext } from '@vid2context/core';
import { createNodeContext, createRegistry } from '@vid2context/registry/node';
import { describe, expect, it } from 'vitest';

const KEYS = { gemini: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY', nvidia: 'NVIDIA_API_KEY', custom: 'VIDEO_BASE_URL' };

describe.skipIf(!process.env.LIVE)('watching a real video', () => {
  for (const [service, key] of Object.entries(KEYS)) {
    it.skipIf(!process.env[key])(
      `${service} notices the elephants in "Me at the zoo"`,
      async () => {
        const c = await getVideoContext(
          createRegistry(),
          'https://www.youtube.com/watch?v=jNQXAC9IVRw',
          { mode: 'video', chain: { only: [service] } },
          createNodeContext(),
        );
        const notes = c.visual ?? [];
        expect(notes[0]?.producer).toContain(service);
        expect(notes.map((n) => n.text).join(' ')).toMatch(/elephant/i);
        expect(notes.every((n) => n.atSec >= 0 && n.atSec <= 20)).toBe(true);
      },
      600_000,
    );
  }
});
