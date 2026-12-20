import test from 'node:test';
import assert from 'node:assert/strict';
import { extractBuildShaFromRelease } from '../src/services/updateService.ts';

test('extractBuildShaFromRelease extracts 7-char build SHA from release body', () => {
  const sha = extractBuildShaFromRelease(
    'Latest automated Android production APK build (94275b420b41454d816499162b08c466eacbea33).',
    'PharmaScan Latest APK'
  );
  assert.equal(sha, '94275b4');
});

test('extractBuildShaFromRelease returns null when no SHA is present', () => {
  const sha = extractBuildShaFromRelease('Manual release notes', 'PharmaScan');
  assert.equal(sha, null);
});
