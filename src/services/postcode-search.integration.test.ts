import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import prisma from '@config/database.ts';
import { countPostcodes, findAllPostcodes, type FindPostcodesFilter } from '@/repositories/postcode.repository.ts';

it('normalizes spaced and compact searches before sorting and paginating postcode results', async (t) => {
  const boroughId = randomUUID();
  await prisma.borough.create({ data: { boroughId, name: boroughId, slug: boroughId } });
  t.after(async () => {
    await prisma.postcode.deleteMany({ where: { boroughId } });
    await prisma.borough.delete({ where: { boroughId } });
  });
  await prisma.postcode.createMany({ data: [
    { boroughId, code: 'ZZ91AA', outcode: 'ZZ9', incode: '1AA' },
    { boroughId, code: 'ZZ9 6AB', outcode: 'ZZ9', incode: '6AB' },
    { boroughId, code: 'ZZ96AC', outcode: 'ZZ9', incode: '6AC' },
    { boroughId, code: 'ZZ90 6AB', outcode: 'ZZ90', incode: '6AB' },
  ] });

  const codes = async (filter: FindPostcodesFilter, limit = 10, offset = 0) =>
    (await findAllPostcodes(limit, offset, { boroughId, ...filter })).map(({ code }) => code.replace(/\s/g, ''));
  assert.equal(await countPostcodes({ boroughId, postcodePrefix: 'zz9 6' }), 2);
  assert.equal(await countPostcodes({ boroughId, postcodePrefix: 'ZZ96' }), 2);
  assert.deepEqual(await codes({ postcodePrefix: 'zz9 6' }, 1), ['ZZ96AB']);
  assert.deepEqual(await codes({ postcodePrefix: 'ZZ96' }, 1, 1), ['ZZ96AC']);
  assert.deepEqual(await codes({ postcodePrefix: 'zz9 6ab' }), ['ZZ96AB']);
  assert.deepEqual((await codes({ outcode: 'ZZ9' })).sort(), ['ZZ91AA', 'ZZ96AB', 'ZZ96AC']);
});
