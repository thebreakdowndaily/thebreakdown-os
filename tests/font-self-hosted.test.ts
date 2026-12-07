import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('app/layout.tsx self-hosted fonts', () => {
  const layoutPath = path.resolve(process.cwd(), 'app/layout.tsx');
  const layoutSource = fs.readFileSync(layoutPath, 'utf8');

  it('does not depend on next/font/google at build time', () => {
    expect(layoutSource).not.toContain('next/font/google');
    expect(layoutSource).toContain("import localFont from 'next/font/local'");
  });

  it('preserves canonical typography CSS variables', () => {
    expect(layoutSource).toContain("variable: '--font-inter'");
    expect(layoutSource).toContain("variable: '--font-playfair'");
    expect(layoutSource).toContain("variable: '--font-source-serif'");
  });

  it('references existing valid WOFF2 font files', () => {
    const matches = [...layoutSource.matchAll(/['"](\.\/fonts\/[^'"]+\.woff2)['"]/g)];
    expect(matches.length).toBeGreaterThanOrEqual(5);

    for (const [, relPath] of matches) {
      const fullPath = path.resolve(path.dirname(layoutPath), relPath);
      expect(fs.existsSync(fullPath), `Missing font file: ${relPath}`).toBe(true);
      const header = fs.readFileSync(fullPath).subarray(0, 4).toString('ascii');
      expect(header, `Invalid WOFF2 magic header in ${relPath}`).toBe('wOF2');
    }
  });
});
