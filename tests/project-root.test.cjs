const test = require('node:test');
const assert = require('node:assert/strict');
const { projectRoot, openProjectFolder } = require('../build/lib/runtime.cjs');

test('project root is the .prproj folder, or its parent for a project-files folder', () => {
  const cases = {
    '/Users/e/Movies/Show/2026-01-01 Video & More/project-files/Video.prproj': '/Users/e/Movies/Show/2026-01-01 Video & More',
    '/Users/e/Movies/Show/Episode/Project Files/Video.prproj': '/Users/e/Movies/Show/Episode',
    '/Users/e/Movies/Show/Episode/Video.PRPROJ': '/Users/e/Movies/Show/Episode',
    '/Users/e/Library/CloudStorage/Drive/My Drive/Edit/a.prproj': '/Users/e/Library/CloudStorage/Drive/My Drive/Edit',
    '/Volumes/SSD/Edit/a.prproj': '/Volumes/SSD/Edit',
    '\\\\?\\C:\\Users\\e\\Videos\\Edit\\a.prproj': 'C:/Users/e/Videos/Edit',
    '\\\\?\\UNC\\server\\share\\Edit\\a.prproj': '//server/share/Edit',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(projectRoot(input), expected, input);
});

test('unsaved, relative and shared-location projects are refused', () => {
  for (const path of [undefined, '', 'a.prproj', '/Users/e/Edit/a.txt', '/Users/e/Edit/../a.prproj', '/a.prproj',
    '/Users/e/a.prproj', '/Users/e/Desktop/a.prproj', '/Users/e/Documents/project-files/a.prproj',
    '/Users/e/Downloads/a.prproj', '/Users/e/Movies/a.prproj', '/Users/e/Dropbox/a.prproj',
    '/Users/e/Library/CloudStorage/Drive/a.prproj',
    '/Users/e/Library/CloudStorage/Drive/My Drive/a.prproj', '/Volumes/SSD/a.prproj', '/Volumes/SSD/project-files/a.prproj',
    'C:\\a.prproj', 'C:\\Users\\e\\Desktop\\a.prproj', '\\\\server\\share\\a.prproj'])
    assert.throws(() => projectRoot(path), { code: 'PROJECT_FOLDER_UNAVAILABLE' }, String(path));
});

test('opening the root tries literal then encoded URLs and rejects a different folder', async () => {
  const root = '/Users/e/Movies/A #1';
  const urls = [];
  const folder = { isFolder: true, nativePath: root };
  const found = await openProjectFolder({ async getEntryWithUrl(url) {
    urls.push(url);
    return url.includes('%23') ? folder : { isFolder: true, nativePath: '/Users/e/Movies/A ' };
  } }, root + '/a.prproj');
  assert.equal(found, folder);
  assert.deepEqual(urls, ['file:' + root, 'file:/Users/e/Movies/A%20%231']);
  await assert.rejects(openProjectFolder({ async getEntryWithUrl() {
    return { isFolder: true, nativePath: '/Users/e' };
  } }, root + '/a.prproj'), { code: 'PROJECT_FOLDER_UNAVAILABLE' });
});
