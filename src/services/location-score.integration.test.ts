import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import request from 'supertest';
import app from '@/index.ts';
import prisma from '@config/database.ts';
import { UserRole } from '@/generated/prisma/enums.ts';
import { grantAdminReportCredits } from '@/repositories/billing.repository.ts';
import { generateAccessToken } from '@/utils/jwt.token.ts';
import { processScoreReportJobsOnce } from './score-report.service.ts';

it('applies audited overrides to live scores and newly generated reports', async (t) => {
  const adminId = randomUUID();
  const adminEmail = 'federico@roomreview.co.uk';
  const tenantId = randomUUID();
  const boroughId = randomUUID();
  const postcodeId = randomUUID();
  const adminPath = '/api/v1/admin/location-scores';
  const boroughPath = `${adminPath}/borough/${boroughId}`;
  const postcodePath = `${adminPath}/postcode/${postcodeId}`;
  const publicPreview = '/api/v1/score-reports/preview';
  const emptyOverrides = { safety: null, affordability: null, transport: null, amenities: null, health: null, education: null };

  t.after(async () => {
    await prisma.adminAuditLog.deleteMany({ where: { actorUserId: adminId } });
    await prisma.scoreReport.deleteMany({ where: { boroughId } });
    await prisma.user.deleteMany({ where: { userId: { in: [adminId, tenantId] } } });
    await prisma.postcode.deleteMany({ where: { postcodeId } });
    await prisma.borough.deleteMany({ where: { boroughId } });
  });

  const makeSession = async (userId: string, email: string, role: UserRole) => {
    await prisma.user.create({
      data: { userId, email, firstName: 'QA', lastName: 'Location', passwordHash: 'test', role, isActive: true, isEmailVerified: true },
    });
    const token = generateAccessToken({ sub: userId, email, role });
    await prisma.session.create({
      data: { userId, accessTokenId: token.jti, accessTokenExpiry: new Date(Date.now() + 300_000) },
    });
    return `Bearer ${token.token}`;
  };
  const admin = await makeSession(adminId, adminEmail, UserRole.ADMIN);
  const tenant = await makeSession(tenantId, `${tenantId}@example.test`, UserRole.TENANT);
  const boroughName = `North test ${boroughId}`;
  await prisma.borough.create({
    data: { boroughId, name: boroughName, slug: boroughId, metrics: { crimeScore: 20, population: 321 } },
  });
  await prisma.postcode.create({
    data: { postcodeId, boroughId, code: 'NW1 6XE', outcode: 'NW1', incode: '6XE', metrics: { transportScore: 60, rating: 4 } },
  });

  await request(app).get(boroughPath).expect(401);
  await request(app).patch(boroughPath).set('Authorization', tenant).expect(401);
  const boroughMatches = await request(app).get(`${adminPath}/borough`).query({ q: 'north TEST' }).set('Authorization', admin).expect(200);
  assert.ok(boroughMatches.body.data.some(({ id }: { id: string }) => id === boroughId));
  const postcodeMatches = await request(app).get(`${adminPath}/postcode`).query({ q: 'nw16' }).set('Authorization', admin).expect(200);
  assert.deepEqual(postcodeMatches.body.data, [{ id: postcodeId, label: 'NW1 6XE', borough: boroughName }]);

  const initial = (await request(app).get(boroughPath).set('Authorization', admin).expect(200)).body.data;
  assert.equal(initial.sourceScores.safety, 80);
  const overrides = { ...emptyOverrides, safety: 0, transport: 100 };
  await request(app).post(`${boroughPath}/preview`).set('Authorization', admin)
    .send({ overrides: { ...overrides, transport: 101 } }).expect(400);
  const preview = await request(app).post(`${boroughPath}/preview`).set('Authorization', admin).send({ overrides }).expect(200);
  assert.deepEqual(preview.body.data, { score: 47, breakdown: { safety: 0, transport: 100 } });
  assert.equal((await request(app).post(publicPreview).send({ boroughId }).expect(200)).body.data.overallScore, 80);
  const saved = await request(app).patch(boroughPath).set('Authorization', admin).send({ revision: initial.revision, overrides }).expect(200);
  assert.deepEqual(saved.body.data.result, preview.body.data);
  await request(app).patch(boroughPath).set('Authorization', admin).send({ revision: initial.revision, overrides: emptyOverrides }).expect(400);
  assert.deepEqual((await prisma.borough.findUniqueOrThrow({ where: { boroughId } })).metrics, {
    crimeScore: 20, population: 321, scoreOverrides: overrides,
  });
  const audit = await prisma.adminAuditLog.findFirst({ where: { actorUserId: adminId, resourceId: boroughId } });
  assert.ok(audit?.action.includes('PATCH'));

  const postcode = (await request(app).get(postcodePath).set('Authorization', admin).expect(200)).body.data;
  const changedPostcode = await request(app).patch(postcodePath).set('Authorization', admin)
    .send({ revision: postcode.revision, overrides: { ...emptyOverrides, transport: 90 } }).expect(200);
  assert.equal(changedPostcode.body.data.result.score, 90);
  const score = (await request(app).post(publicPreview).send({ boroughId, postcodeId }).expect(200)).body.data;
  assert.equal(score.overallScore, 66);

  await grantAdminReportCredits({ userId: tenantId, credits: 1, adminEmail });
  const created = await request(app).post('/api/v1/score-reports').set('Authorization', tenant).send({ boroughId, postcodeId }).expect(201);
  await processScoreReportJobsOnce();
  const report = (await request(app).get(`/api/v1/score-reports/${created.body.data.scoreReportId}`).set('Authorization', tenant).expect(200)).body.data;
  assert.equal(report.status, 'READY');
  assert.equal(report.overallScore, score.overallScore);
  assert.deepEqual(report.scoreBreakdown, score.scoreBreakdown);

  const reset = await request(app).patch(postcodePath).set('Authorization', admin)
    .send({ revision: changedPostcode.body.data.revision, overrides: emptyOverrides }).expect(200);
  assert.equal(reset.body.data.result.score, 60);
});
