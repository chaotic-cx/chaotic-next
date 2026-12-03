import { describe, expect, it } from 'vitest';
import { capScanPaths, MAX_REPO_FILES } from './repo-files';

describe('capScanPaths', () => {
  const patches = [...Array(MAX_REPO_FILES + 2).keys()].map((index) => `${index}.patch`);

  it('keeps the first MAX_REPO_FILES ordinary paths in their order', () => {
    expect(capScanPaths(patches)).toEqual(patches.slice(0, MAX_REPO_FILES));
  });

  it('keeps .SRCINFO and install scriptlets beyond the cap without counting them', () => {
    const paths = ['.SRCINFO', ...patches, 'gtk2.install', 'sub/update.hook'];

    expect(capScanPaths(paths)).toEqual([
      '.SRCINFO',
      ...patches.slice(0, MAX_REPO_FILES),
      'gtk2.install',
      'sub/update.hook',
    ]);
  });
});
