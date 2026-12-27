import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Field,
  PageHeader,
  PageSkeleton,
  Tabs,
  buttonClasses,
  cx,
} from './ui';

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('design system primitives', () => {
  it('cx joins truthy classes only', () => {
    expect(cx('a', false, null, undefined, 'b')).toBe('a b');
  });

  it('buttons have variants, sizes and a visible focus ring', () => {
    expect(buttonClasses()).toContain('bg-brand');
    expect(buttonClasses({ variant: 'secondary' })).toContain('border-line-strong');
    expect(buttonClasses({ variant: 'danger' })).toContain('bg-red-600');
    expect(buttonClasses({ size: 'lg' })).toContain('h-12');
    expect(buttonClasses()).toContain('focus-visible:ring-2');
    expect(render(createElement(Button, { type: 'submit', children: 'Go' }))).toMatch(
      /<button[^>]*type="submit"/,
    );
  });

  it('fields link their label, error and hint for screen readers', () => {
    const withError = render(createElement(Field, { id: 'email', label: 'Email', error: 'Bad' }));
    expect(withError).toContain('for="email"');
    expect(withError).toContain('aria-invalid="true"');
    expect(withError).toContain('aria-describedby="email-error"');
    expect(withError).toContain('id="email-error"');
    const withHint = render(createElement(Field, { id: 'pw', label: 'Password', hint: '8+' }));
    expect(withHint).toContain('aria-describedby="pw-hint"');
  });

  it('alerts use role=alert for errors and role=status otherwise', () => {
    expect(render(createElement(Alert, { children: 'x' }))).toContain('role="alert"');
    expect(render(createElement(Alert, { tone: 'info', children: 'x' }))).toContain(
      'role="status"',
    );
  });

  it('badge, empty state, page header and skeleton render their content', () => {
    expect(render(createElement(Badge, { tone: 'success', children: 'Done' }))).toContain('Done');
    const empty = render(
      createElement(EmptyState, { title: 'No CVs yet', description: 'Upload one.' }),
    );
    expect(empty).toContain('No CVs yet');
    expect(empty).toContain('Upload one.');
    const header = render(createElement(PageHeader, { title: 'Campaigns', eyebrow: 'Acme' }));
    expect(header).toMatch(/<h1[^>]*>Campaigns<\/h1>/);
    expect(render(createElement(PageSkeleton))).toContain('role="status"');
  });

  it('tabs mark the current tab with aria-current', () => {
    const out = render(
      createElement(Tabs, {
        label: 'Views',
        items: [
          { href: '/a', label: 'A', current: true },
          { href: '/b', label: 'B', current: false },
        ],
      }),
    );
    expect(out).toContain('aria-label="Views"');
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
  });
});
