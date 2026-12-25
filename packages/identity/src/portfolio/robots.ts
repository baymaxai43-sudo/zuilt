/**
 * Minimal robots.txt evaluation (RFC 9309): pick the group for our product token
 * ("zuilt") or else "*", then the longest matching Allow/Disallow rule wins (Allow on
 * ties). Supports `*` and `$` in paths. Used to respect site access restrictions
 * before a portfolio page is fetched (spec §7).
 */

export const ROBOTS_PRODUCT_TOKEN = 'zuilt';

interface Rule {
  allow: boolean;
  pattern: string;
}

function parseGroups(robots: string): Map<string, Rule[]> {
  const groups = new Map<string, Rule[]>();
  let agents: string[] = [];
  let lastWasAgent = false;
  for (const rawLine of robots.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const sep = line.indexOf(':');
    if (sep < 0) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) agents = [];
      agents.push(value.toLowerCase());
      for (const a of agents) if (!groups.has(a)) groups.set(a, []);
      lastWasAgent = true;
    } else if (key === 'allow' || key === 'disallow') {
      lastWasAgent = false;
      if (key === 'disallow' && value === '') continue; // empty disallow = allow all
      for (const a of agents) groups.get(a)?.push({ allow: key === 'allow', pattern: value });
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${regex}${anchored ? '$' : ''}`).test(path);
}

/** Whether `pathWithQuery` may be fetched under `robots` for our product token. */
export function isAllowedByRobots(robots: string, pathWithQuery: string): boolean {
  const groups = parseGroups(robots.slice(0, 512 * 1024));
  const rules =
    [...groups.entries()].find(
      ([agent]) => agent === ROBOTS_PRODUCT_TOKEN || agent.startsWith(`${ROBOTS_PRODUCT_TOKEN}-`),
    )?.[1] ??
    groups.get('*') ??
    [];
  let best: Rule | null = null;
  for (const rule of rules) {
    if (!matches(rule.pattern, pathWithQuery)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}
