import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PostcodeListQueryDto } from '@/dto/pagination.dto.ts';
import { getPostcodePrefixCandidates } from './postcode.ts';

describe('postcode prefix search', () => {
  it('matches compact and spaced postcodes without discarding the inward prefix', () => {
    const codes = ['NW1 2DB', 'NW1 6XE', 'NW16XE'];

    for (const query of [' nw1  6 ', 'nw16']) {
      const prefixes = getPostcodePrefixCandidates(query);
      assert.deepEqual(codes.filter((code) => prefixes.some((prefix) => code.startsWith(prefix))), [
        'NW1 6XE',
        'NW16XE',
      ]);
    }
  });

  it('supports partial outward codes and different outward code lengths', () => {
    assert.deepEqual(getPostcodePrefixCandidates('NW'), ['NW']);
    assert.deepEqual(getPostcodePrefixCandidates('NW1'), ['NW1']);
    assert.deepEqual(getPostcodePrefixCandidates('E1 6'), ['E16', 'E1 6']);
    assert.deepEqual(getPostcodePrefixCandidates('SW1A1'), ['SW1A1', 'SW1A 1']);
  });

  it('validates postcode prefixes and keeps the existing outward code filter', () => {
    assert.equal(PostcodeListQueryDto.safeParse({ postcodePrefix: ' sw1a  1aa ' }).success, true);
    assert.equal(PostcodeListQueryDto.safeParse({ outcodePrefix: 'SW1A' }).success, true);
    assert.equal(PostcodeListQueryDto.safeParse({ postcodePrefix: 'NW1%' }).success, false);
    assert.equal(PostcodeListQueryDto.safeParse({ postcodePrefix: 'NW16XEZA' }).success, false);
  });
});
