import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import HomePage from '@/app/page';
import { FAQ_ITEMS, SIGN_IN_HREF, SIGN_UP_HREF } from './landing';
import { AuthShell } from './auth-shell';

/**
 * Landing page (public, static). Rendered to HTML on the server, the same way Next
 * prerenders it, and checked for structure, honest copy and where the CTAs go.
 */

const html = renderToStaticMarkup(createElement(HomePage));

function anchors(markup: string): { href: string; text: string }[] {
  return [...markup.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: m[1]!,
    text: m[2]!
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  }));
}

describe('landing page', () => {
  it('has one h1 with the headline, landmarks and a skip link', () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain('Your career on autopilot');
    expect(html).toMatch(/<header[\s>]/);
    expect(html).toMatch(/<main id="main"/);
    expect(html).toMatch(/<footer[\s>]/);
    expect(html).toContain('href="#main"');
  });

  it('says ZUILT is just launching (early access is messaging only)', () => {
    expect(html).toContain('Early access');
    expect(html).toContain('just launching');
    // No waitlist: there is no form, no email capture and no early-access endpoint.
    expect(html).not.toMatch(/<form[\s>]/);
    expect(html).not.toMatch(/type="email"/);
    expect(html).not.toContain('/api/early-access');
  });

  it('sends every early-access CTA to the normal sign-up page', () => {
    const links = anchors(html);
    const cta = links.filter((l) => /early access/i.test(l.text));
    expect(cta.length).toBeGreaterThanOrEqual(3); // nav, hero, final CTA
    for (const l of cta) expect(l.href).toBe(SIGN_UP_HREF);
    expect(SIGN_UP_HREF).toBe('/register');
    expect(links.some((l) => l.href === SIGN_IN_HREF && /sign in/i.test(l.text))).toBe(true);
  });

  it('has the how-it-works, features, trust, FAQ and final CTA sections', () => {
    for (const id of ['how-it-works', 'features', 'trust', 'faq', 'early-access']) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const feature of [
      'A central agent',
      'Campaigns',
      'CV library &amp; verified identity',
      'Opportunity discovery &amp; matching',
      'Automation modes',
      'Activity',
    ]) {
      expect(html).toContain(feature);
    }
    expect(html).toContain('You stay in control');
    expect(html).toContain('Private by default');
    expect(html.match(/<details/g)).toHaveLength(FAQ_ITEMS.length);
  });

  it('marks unbuilt features as coming soon and labels the hero visual as an illustration', () => {
    expect(html.match(/Coming soon/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).toContain('Tailored applications &amp; auto-apply');
    expect(html).toContain('Integrations');
    expect(html).toContain('Illustration of the product. Not real listings.');
  });

  it('never names the AI model company or the hosting provider', () => {
    expect(html).not.toMatch(/google|openai|anthropic|render\.com|\bRender\b/i);
  });

  it('keeps decorative visuals hidden from assistive technology', () => {
    expect(html).toContain('aria-hidden="true"');
    expect(html).toMatch(/motion-safe:animate-/); // motion only without reduced-motion
  });
});

describe('auth shell', () => {
  it('shows the early-access badge, the title and the form slot', () => {
    const out = renderToStaticMarkup(
      createElement(AuthShell, {
        title: 'Create your account',
        children: createElement('p', null, 'FORM'),
      }),
    );
    expect(out).toContain('Early access');
    expect(out).toContain('<h1');
    expect(out).toContain('Create your account');
    expect(out).toContain('FORM');
  });
});
