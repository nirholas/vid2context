/**
 * RFC 9116 security.txt: where to report a vulnerability. Expires is set at
 * build time to 180 days ahead, so each deploy renews it and it never lapses
 * while the site is maintained (the RFC recommends less than a year).
 */
import type { APIRoute } from 'astro';
import { SITE_URL } from '../../data/site.ts';

const REPO = 'https://github.com/nirholas/vid2context';
const LIFETIME_MS = 180 * 24 * 3600 * 1000;

export const GET: APIRoute = () => {
  const expires = new Date(Date.now() + LIFETIME_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const body = [
    `Contact: ${REPO}/security/advisories/new`,
    `Expires: ${expires}`,
    'Preferred-Languages: en',
    `Canonical: ${SITE_URL}/.well-known/security.txt`,
    `Policy: ${REPO}/blob/main/SECURITY.md`,
    '',
  ].join('\n');
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
