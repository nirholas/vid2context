import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { grokInstructions, landingPage } from '../../../packages/server/src/routes/read.ts';

const GROK = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(GROK, '..', '..');
const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

function frontMatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m?.[1]) throw new Error('SKILL.md has no front matter');
  const out: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(line);
    if (!kv?.[1]) throw new Error(`Unexpected front matter line: ${line}`);
    out[kv[1]] = kv[2] ?? '';
  }
  return out;
}

describe('Grok integration', () => {
  const skill = read(GROK, 'skills', 'vid2context', 'SKILL.md');

  it('the skill has a name matching its folder and says when to use it', () => {
    const fm = frontMatter(skill);
    expect(fm.name).toBe('vid2context');
    expect(fm.description?.length).toBeGreaterThan(50);
    expect(fm.description?.length).toBeLessThanOrEqual(1024);
    expect(fm.description).toMatch(/Use whenever/);
  });

  it('every tool the skill names is in the MCP tools contract', () => {
    const contract = read(REPO, 'docs', 'contracts', 'mcp-tools.md');
    const named = new Set([...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1] as string));
    for (const name of named) expect(contract, `${name} is named in SKILL.md`).toContain(`\`${name}\``);
    expect(named.has('get_outline') && named.has('get_section') && named.has('search_transcript')).toBe(true);
  });

  it('the skill and the instructions point at the read route and the MCP endpoint the server serves', () => {
    expect(skill).toContain('https://vid2context.com/read?url=');
    const instructions = read(GROK, 'custom-instructions.md');
    expect(instructions).toContain(grokInstructions('https://vid2context.com'));
    const page = landingPage('https://vid2context.com');
    expect(page).toContain('https://vid2context.com/mcp');
    expect(page).toContain('integrations/grok/skills/vid2context/SKILL.md');
  });
});
