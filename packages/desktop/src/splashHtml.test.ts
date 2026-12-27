import { describe, expect, it } from 'vitest';
import { buildDesktopSplashDataUrl } from './splashHtml.js';

describe('Desktop boot splash HTML (Arc UI theme + motion hygiene)', () => {
  it('adapts to light/dark prefers-color-scheme and disables animations under prefers-reduced-motion', () => {
    const dataUrl = buildDesktopSplashDataUrl();
    expect(dataUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);

    const html = decodeURIComponent(dataUrl.slice('data:text/html;charset=utf-8,'.length));
    // Dark Matte Charcoal default + Warm Paper light scheme adaptation
    expect(html).toContain('<meta name="color-scheme" content="dark light" />');
    expect(html).toContain('--bg:#111214;');
    expect(html).toContain('@media (prefers-color-scheme: light)');
    expect(html).toContain('--bg:#E8E4DA;');
    expect(html).toContain('--title-solid:#1B1D22;');

    // Reduced-motion and forced-colors accessibility guards
    expect(html).toContain('@media (prefers-reduced-motion: reduce)');
    expect(html).toContain('animation:none !important;');
    expect(html).toContain('@media (forced-colors: active)');
    expect(html).toContain('color:CanvasText');
  });
});
