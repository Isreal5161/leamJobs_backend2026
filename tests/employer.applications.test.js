import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.R2_ENDPOINT = 'https://test.r2.cloudflarestorage.com';
process.env.R2_BUCKET_NAME = 'test-bucket';
process.env.R2_ACCESS_KEY_ID = 'test-key-id';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';

const mockPrisma = {
  authSession: {
    findFirst: jest.fn().mockImplementation(async ({ where }) => ({
      userId: where.userId,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user: { isActive: true, role: where.id },
    })),
  },

  user: { findUnique: jest.fn() },
  $queryRaw: jest.fn(),
  application: {
    findMany: jest.fn(),
    count: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  job: { findFirst: jest.fn() },
  conversation: {
    findMany: jest.fn(),
    count: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
  },
  message: { count: jest.fn(), groupBy: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
  $transaction: jest.fn(),
};

// Mock S3Client for R2
let mockSend;
jest.unstable_mockModule('@aws-sdk/client-s3', () => {
  mockSend = jest.fn();
  return {
    S3Client: jest.fn(() => ({
      send: mockSend,
    })),
    PutObjectCommand: jest.fn((input) => input),
    GetObjectCommand: jest.fn((input) => {
      // For GetObjectCommand, we'll resolve with the pdf-content as a stream
      return {
        ...input,
        __isGetObjectCommand: true,
      };
    }),
    DeleteObjectCommand: jest.fn((input) => input),
  };
});

jest.unstable_mockModule('../src/config/database.js', () => ({
  prisma: mockPrisma,
  checkDatabaseHealth: jest.fn(),
}));

const { default: app } = await import('../src/app.js');

// Now import storage functions
const { uploadObject, deleteObject } = await import('../src/services/storage/storage.service.js');

const employerA = '11111111-1111-4111-8111-111111111111';
const employerB = '22222222-2222-4222-8222-222222222222';
const jobA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const jobB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const applicationA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const seekerA = '33333333-3333-4333-8333-333333333333';
const conversationA = '44444444-4444-4444-8444-444444444444';

const token = (role, subject) => jwt.sign({ sub: subject, role, sid: role }, process.env.JWT_SECRET, {
  algorithm: 'HS256', issuer: process.env.JWT_ISSUER, audience: process.env.JWT_AUDIENCE, expiresIn: '1h',
});

const profile = {
  professionalTitle: 'Frontend Engineer',
  profilePictureUrl: '/api/seeker/profile/picture',
  country: 'Nigeria', state: 'Lagos', city: 'Lagos', location: 'Lagos, Nigeria',
  bio: 'Builds accessible products.', skills: ['React', 'TypeScript'],
  availability: 'AVAILABLE_SOON',
  education: [{ id: 'education-1', degree: 'BSc', school: 'University', year: '2024' }],
  experience: [{ id: 'experience-1', jobTitle: 'Engineer', company: 'Acme', description: 'Built products.' }],
  certifications: [{ id: 'certification-1', name: 'AWS', issuer: 'Amazon' }],
  languages: [{ id: 'language-1', name: 'English', proficiency: 'Fluent' }],
  projects: [{ id: 'project-1', name: 'Portfolio', description: 'A project' }],
  linkedinUrl: 'https://linkedin.com/in/example',
};

const seeker = { id: seekerA, firstName: 'Ada', lastName: 'Lovelace', seekerProfile: profile };
const detailApplication = (overrides = {}) => ({
  id: applicationA,
  jobId: jobA,
  status: 'APPLIED',
  coverLetter: 'I would love to contribute.',
  resumeUrl: null,
  resumeObjectKey: null,
  resumeVersion: null,
  resumeSubmittedAt: new Date('2026-09-10T10:00:00.000Z'),
  createdAt: new Date('2026-09-10T10:00:00.000Z'),
  updatedAt: new Date('2026-09-10T10:00:00.000Z'),
  seeker,
  job: { id: jobA, title: 'Frontend Engineer', employerId: employerA, skills: ['React', 'TypeScript', 'Node.js'] },
  ...overrides,
});

const conversation = (overrides = {}) => ({
  id: conversationA,
  seekerId: seekerA,
  employerId: employerA,
  jobId: jobA,
  applicationId: applicationA,
  seeker: { id: seekerA, firstName: 'Ada', lastName: 'Lovelace', seekerProfile: profile },
  employer: { id: employerA, firstName: 'Employer', lastName: 'A', employerProfile: { companyName: 'Employer A', companyLogoUrl: null } },
  job: { id: jobA, title: 'Frontend Engineer', location: 'Lagos', jobType: 'NORMAL_EMPLOYMENT' },
  application: { id: applicationA, status: 'APPLIED', jobId: jobA },
  messages: [],
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.user.findUnique.mockResolvedValue({
    isActive: true,
    role: 'EMPLOYER',
    phone: '+2348012345678',
    employerProfile: { companyName: 'Employer A' },
  });
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.application.findMany.mockResolvedValue([]);
  mockPrisma.application.count.mockResolvedValue(0);
  mockPrisma.application.findFirst.mockResolvedValue(null);
  mockPrisma.application.findUnique.mockResolvedValue(null);
  mockPrisma.application.update.mockResolvedValue(detailApplication({ status: 'REVIEWING' }));
  mockPrisma.conversation.findMany.mockResolvedValue([]);
  mockPrisma.conversation.count.mockResolvedValue(0);
  mockPrisma.conversation.findFirst.mockResolvedValue(null);
  mockPrisma.conversation.findUnique.mockResolvedValue(null);
  mockPrisma.conversation.create.mockResolvedValue(conversation());
  mockPrisma.message.count.mockResolvedValue(0);
  mockPrisma.message.groupBy.mockResolvedValue([]);
  mockPrisma.message.updateMany.mockResolvedValue({ count: 0 });

  // Reset S3 mock
  mockSend.mockReset();
  mockSend.mockImplementation((command) => {
    if (command.__isGetObjectCommand) {
      // Return a stream-like body for GetObjectCommand
      return Promise.resolve({
        Body: (async function* () {
          yield Buffer.from('pdf-content');
        })(),
      });
    }
    return Promise.resolve({});
  });
});

describe('Employer Applications authorization and privacy', () => {
  test('unauthenticated application requests are rejected', async () => {
    const response = await request(app).get(`/api/employer/jobs/${jobA}/applications`);
    expect(response.status).toBe(401);
  });

  test.each(['SEEKER', 'ADMIN'])('%s cannot access employer applications', async (role) => {
    mockPrisma.user.findUnique.mockResolvedValue({ isActive: true, role });
    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications`)
      .set('Authorization', `Bearer ${token(role, seekerA)}`);
    expect(response.status).toBe(403);
  });

  test('Employer A list is scoped by the authenticated employer and excludes sensitive identity data', async () => {
    mockPrisma.application.findMany.mockResolvedValue([detailApplication()]);

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications?employerId=${employerB}&userId=${employerB}`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.applications[0]).toMatchObject({ id: applicationA, jobId: jobA, status: 'APPLIED' });
    expect(response.body.data.applications[0].applicant).not.toHaveProperty('id');
    expect(response.body.data.applications[0].applicant).not.toHaveProperty('email');
    expect(mockPrisma.application.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: jobA, job: { employerId: employerA } } }));
    expect(mockPrisma.application.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }));
  });

  test('returns server-calculated job fit for the specific employer job', async () => {
    mockPrisma.application.findMany.mockResolvedValue([detailApplication()]);
    mockPrisma.application.count.mockResolvedValue(1);

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.applications[0].applicant.jobFitScore).toBe(67);
    expect(response.body.data.applications[0].applicant.availability).toBe('AVAILABLE_SOON');
    expect(mockPrisma.application.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ job: { select: expect.objectContaining({ skills: true }) } }),
    }));
  });

  test('job fit uses unique normalized job skills and is independent of subscription and availability', async () => {
    const normalizedProfile = {
      ...profile,
      skills: [' React ', 'react', 'NODE.JS', 'TypeScript', ' node.js '],
    };
    const normalizedApplication = detailApplication({
      seeker: { ...seeker, seekerProfile: normalizedProfile },
      job: { id: jobA, title: 'Frontend Engineer', employerId: employerA, skills: ['React', ' react ', 'Node.js', 'SQL', ' sql '] },
    });
    const scenarios = [
      { subscriptionTier: 'BASIC', visibilityBoosted: false, availability: 'AVAILABLE_NOW' },
      { subscriptionTier: 'PROFESSIONAL', visibilityBoosted: false, availability: 'AVAILABLE_SOON' },
      { subscriptionTier: 'PREMIUM', visibilityBoosted: true, availability: 'NOT_AVAILABLE' },
    ];
    const scores = [];

    for (const presentation of scenarios) {
      const applicationForPresentation = detailApplication({
        ...normalizedApplication,
        seeker: {
          ...normalizedApplication.seeker,
          seekerProfile: { ...normalizedProfile, availability: presentation.availability },
        },
      });
      mockPrisma.application.findMany.mockResolvedValue([applicationForPresentation]);
      mockPrisma.application.count.mockResolvedValue(1);
      mockPrisma.$queryRaw.mockResolvedValue([{ id: seekerA, ...presentation }]);

      const response = await request(app)
        .get(`/api/employer/jobs/${jobA}/applications`)
        .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

      const applicant = response.body.data.applications[0].applicant;
      scores.push(applicant.jobFitScore);
      expect(applicant).toMatchObject({
        subscriptionTier: presentation.subscriptionTier,
        availability: presentation.availability,
        jobFitScore: 67,
      });
      expect(applicant.jobFitScore).toBeGreaterThanOrEqual(0);
      expect(applicant.jobFitScore).toBeLessThanOrEqual(100);
    }

    expect(scores).toEqual([67, 67, 67]);
  });

  test('returns null job fit when the authoritative job has no skills', async () => {
    mockPrisma.application.findMany.mockResolvedValue([detailApplication({ job: { id: jobA, title: 'Frontend Engineer', employerId: employerA, skills: [] } })]);
    mockPrisma.application.count.mockResolvedValue(1);

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.applications[0].applicant.jobFitScore).toBeNull();
  });

  test('Employer B cannot access Employer A application detail', async () => {
    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerB)}`);

    expect(response.status).toBe(404);
    expect(mockPrisma.application.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: applicationA, jobId: jobA, job: { employerId: employerB } } }));
  });

  test('application detail exposes profile and application data but no unrelated sensitive fields', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication());

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.application.applicant).toMatchObject({ fullName: 'Ada Lovelace', professionalTitle: 'Frontend Engineer', skills: ['React', 'TypeScript'], jobFitScore: 67 });
    expect(response.body.data.application.applicant.availability).toBe('AVAILABLE_SOON');
    expect(response.body.data.application).toHaveProperty('coverLetter');
    expect(response.body.data.application).not.toHaveProperty('passwordHash');
    expect(response.body.data.application).not.toHaveProperty('wallet');
    expect(response.body.data.application).not.toHaveProperty('email');
    expect(response.body.data.application).not.toHaveProperty('phone');
    expect(response.body.data.application).not.toHaveProperty('resumeObjectKey');
    expect(response.body.data.application.applicant.profilePictureUrl).toBe('/api/seeker/profile/picture');
  });

  test('application detail preserves the CV snapshot captured when the candidate applied', async () => {
    const capturedSnapshot = {
      personalInfo: { fullName: 'Ada Lovelace', title: 'Original role', email: 'ada@example.com' },
      summary: 'Profile at the time of application.',
      experience: [],
      education: [],
      skills: ['Original skill'],
      certifications: [],
    };
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      cvSnapshot: {
        id: 'cv-snapshot-1',
        source: 'LEAMJOBS_TEMPLATE',
        templateId: 'professional',
        templateName: 'Professional',
        templateVersion: '1',
        snapshotCapturedAt: new Date('2026-09-10T10:00:00.000Z'),
        snapshot: capturedSnapshot,
      },
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, bio: 'A newer profile summary.', skills: ['New skill'] },
      },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.application.cvSnapshot.snapshot).toEqual(capturedSnapshot);
    expect(response.body.data.application.cvSnapshot.snapshot.summary).toBe('Profile at the time of application.');
    expect(response.body.data.application.applicant.bio).toBe('A newer profile summary.');
  });

  test('application CV source prefers its immutable template snapshot over current profile and upload data', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      resumeObjectKey: `seekers/${seekerA}/resume/later-upload.pdf`,
      resumeVersion: 'later-upload',
      cvSnapshot: {
        id: 'cv-snapshot-1',
        source: 'LEAMJOBS_TEMPLATE',
        templateId: 'professional',
        templateName: 'Professional',
        templateVersion: '1',
        snapshotCapturedAt: new Date('2026-09-10T10:00:00.000Z'),
        snapshot: { personalInfo: { fullName: 'Ada Lovelace' }, skills: ['Original skill'] },
      },
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, resumeObjectKey: `seekers/${seekerA}/resume/current-profile.pdf` },
      },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.data.application.resume).toMatchObject({
      available: true,
      source: 'template',
      isHistorical: true,
      version: '1',
    });
    expect(response.body.data.application.cvSnapshot.snapshot.skills).toEqual(['Original skill']);
  });

  test('legacy profile CV is reported as a non-historical fallback, never as the submitted CV', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, resumeObjectKey: `seekers/${seekerA}/resume/current-profile.pdf` },
      },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.data.application.resume).toMatchObject({
      available: true,
      source: 'profile',
      isHistorical: false,
      submittedAt: null,
      version: null,
    });
  });

  test('application upload is selected before a newer profile CV', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      resumeObjectKey: `seekers/${seekerA}/resume/submitted.pdf`,
      resumeVersion: 'submitted-version',
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, resumeObjectKey: `seekers/${seekerA}/resume/current-profile.pdf` },
      },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.data.application.resume).toMatchObject({
      available: true,
      source: 'application',
      isHistorical: true,
      version: 'submitted-version',
    });
  });

  test('application with no saved CV is distinguished from the current profile fallback', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      seeker: { ...seeker, seekerProfile: { ...profile, resumeUrl: null, resumeObjectKey: null, cvTemplate: null } },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.data.application.resume).toMatchObject({
      available: false,
      source: null,
      isHistorical: false,
      submittedAt: null,
    });
  });

  test('URL-only application CV is unavailable and does not fall through to the current profile CV', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      resumeUrl: 'https://files.example/old-private-cv.pdf',
      resumeObjectKey: null,
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, resumeObjectKey: `seekers/${seekerA}/resume/current-profile.pdf` },
      },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.data.application.resume).toMatchObject({
      available: false,
      source: null,
      unavailableReason: 'storage_reference_missing',
    });
  });

  test('URL-only legacy profile CV is unavailable and not retrieved through its URL', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      resumeUrl: null,
      resumeObjectKey: null,
      seeker: {
        ...seeker,
        seekerProfile: { ...profile, resumeUrl: 'https://files.example/old-profile-cv.pdf', resumeObjectKey: null, cvTemplate: null },
      },
    }));

    const detailResponse = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(detailResponse.status).toBe(200);
    expect(detailResponse.body.data.application.resume).toMatchObject({
      available: false,
      source: null,
      unavailableReason: 'storage_reference_missing',
    });

    const resumeResponse = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(resumeResponse.status).toBe(404);
    expect(resumeResponse.body.error).toMatchObject({
      code: 'CV_REFERENCE_UNAVAILABLE',
      message: 'The CV cannot be retrieved securely because its storage reference is unavailable.',
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('application applicant receives the current server-derived subscription presentation', async () => {
    mockPrisma.application.findMany.mockResolvedValue([detailApplication()]);
    mockPrisma.application.count.mockResolvedValue(1);
    mockPrisma.$queryRaw.mockResolvedValue([{ id: seekerA, subscriptionTier: 'PREMIUM', visibilityBoosted: true, availability: 'AVAILABLE_SOON' }]);

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.body.data.applications[0].applicant).toMatchObject({
      subscriptionTier: 'PREMIUM',
      featured: true,
      visibilityBoosted: true,
      jobFitScore: 67,
      availability: 'AVAILABLE_SOON',
    });
    const query = mockPrisma.$queryRaw.mock.calls[0][0].strings.join(' ');
    expect(query).toContain('s."status" = \'ACTIVE\'');
    expect(query).toContain('trial."status" = \'ACTIVE\'');
  });
});

describe('Employer Application status and CV access', () => {
  test('valid status updates only the status field after ownership validation', async () => {
    mockPrisma.application.findFirst.mockResolvedValue({ id: applicationA });
    mockPrisma.application.update.mockResolvedValue(detailApplication({ status: 'SHORTLISTED', updatedAt: new Date('2026-09-10T11:00:00.000Z') }));

    const response = await request(app)
      .patch(`/api/employer/jobs/${jobA}/applications/${applicationA}/status`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({
        status: 'SHORTLISTED',
        jobId: jobB,
        seekerId: employerB,
        availability: 'AVAILABLE_NOW',
        subscriptionTier: 'PREMIUM',
        featured: true,
        visibilityBoosted: true,
        jobFitScore: 100,
      });

    expect(response.status).toBe(400);
    expect(mockPrisma.application.update).not.toHaveBeenCalled();

    const validResponse = await request(app)
      .patch(`/api/employer/jobs/${jobA}/applications/${applicationA}/status`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ status: 'SHORTLISTED' });

    expect(validResponse.status).toBe(200);
    expect(mockPrisma.application.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: applicationA }, data: { status: 'SHORTLISTED' } }));
  });

  test('rejects a client-provided jobFitScore before looking up or mutating the application', async () => {
    const response = await request(app)
      .patch(`/api/employer/jobs/${jobA}/applications/${applicationA}/status`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ status: 'SHORTLISTED', jobFitScore: 100 });

    expect(response.status).toBe(400);
    expect(mockPrisma.application.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.application.update).not.toHaveBeenCalled();
  });

  test('invalid status is rejected before database mutation', async () => {
    const response = await request(app)
      .patch(`/api/employer/jobs/${jobA}/applications/${applicationA}/status`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ status: 'NOT_A_STATUS' });

    expect(response.status).toBe(400);
    expect(mockPrisma.application.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.application.update).not.toHaveBeenCalled();
  });

  test('unavailable application CV returns a clear 404 without exposing a storage key', async () => {
    mockPrisma.application.findFirst.mockResolvedValue({ id: applicationA, resumeObjectKey: null });

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(404);
    expect(response.body.message).toBe('CV not available for this application');
  });

  test('owning employer can access an application CV without receiving its storage key', async () => {
    const objectKey = `seekers/${seekerA}/resume/audit-${Date.now()}.pdf`;
    await uploadObject({ objectKey, buffer: Buffer.from('pdf-content') });
    mockPrisma.application.findFirst.mockResolvedValue({ id: applicationA, resumeObjectKey: objectKey });

    try {
      const response = await request(app)
        .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
        .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('application/pdf');
      expect(response.body.toString()).toBe('pdf-content');
    } finally {
      await deleteObject(objectKey);
    }
  });

  test('legacy profile upload fallback retrieves the profile object when no application CV exists', async () => {
    const profileObjectKey = `seekers/${seekerA}/resume/profile.pdf`;
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      seeker: { ...seeker, seekerProfile: { ...profile, resumeObjectKey: profileObjectKey } },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe('pdf-content');
    expect(mockPrisma.application.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        resumeObjectKey: true,
        seeker: { select: { seekerProfile: { select: { resumeUrl: true, resumeObjectKey: true } } } },
      }),
    }));
  });

  test('snapshot source prevents the resume endpoint from falling through to an uploaded object', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({
      resumeObjectKey: `seekers/${seekerA}/resume/unrelated.pdf`,
      cvSnapshot: { id: 'snapshot-1' },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(404);
    expect(response.body.message).toBe('CV not available for this application');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('confirmed missing R2 object is reported without exposing storage metadata', async () => {
    const objectKey = `seekers/${seekerA}/resume/missing-private-file.pdf`;
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({ resumeObjectKey: objectKey }));
    mockSend.mockRejectedValueOnce(Object.assign(new Error(`No object ${objectKey}`), {
      name: 'NotFound',
      Code: 'NotFound',
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(404);
    expect(response.body.error).toMatchObject({
      code: 'STORAGE_OBJECT_MISSING',
      message: 'This file is no longer available in storage.',
    });
    expect(JSON.stringify(response.body)).not.toContain(objectKey);
  });

  test('storage authorization failure is not misreported as a missing object', async () => {
    const objectKey = `seekers/${seekerA}/resume/private.pdf`;
    mockPrisma.application.findFirst.mockResolvedValue(detailApplication({ resumeObjectKey: objectKey }));
    mockSend.mockRejectedValueOnce(Object.assign(new Error(`Access denied for ${objectKey}`), {
      name: 'AccessDenied',
      Code: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    }));

    const response = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', 'Bearer ' + token('EMPLOYER', employerA));

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Something went wrong on our side. Please try again shortly.');
    expect(JSON.stringify(response.body)).not.toContain(objectKey);
    expect(response.body.error?.code).not.toBe('STORAGE_OBJECT_MISSING');
  });

  test('another employer and a mismatched job cannot access an application CV', async () => {
    const otherEmployerResponse = await request(app)
      .get(`/api/employer/jobs/${jobA}/applications/${applicationA}/resume`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerB)}`);
    const mismatchedJobResponse = await request(app)
      .get(`/api/employer/jobs/${jobB}/applications/${applicationA}/resume`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(otherEmployerResponse.status).toBe(404);
    expect(mismatchedJobResponse.status).toBe(404);
  });
});

describe('Employer application conversations', () => {
  test('creates one application-linked conversation for the owning employer', async () => {
    mockPrisma.application.findFirst.mockResolvedValue({ id: applicationA, jobId: jobA, seekerId: seekerA });

    const response = await request(app)
      .post(`/api/employer/jobs/${jobA}/applications/${applicationA}/conversation`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(mockPrisma.conversation.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { seekerId: seekerA, employerId: employerA, jobId: jobA, applicationId: applicationA },
    }));
  });

  test('another employer cannot create or access an application conversation', async () => {
    const response = await request(app)
      .post(`/api/employer/jobs/${jobA}/applications/${applicationA}/conversation`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerB)}`);

    expect(response.status).toBe(404);
    expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
  });

  test('reuses an existing application conversation without creating a duplicate', async () => {
    mockPrisma.application.findFirst.mockResolvedValue({ id: applicationA, jobId: jobA, seekerId: seekerA });
    mockPrisma.conversation.findUnique.mockResolvedValue(conversation());

    const response = await request(app)
      .post(`/api/employer/jobs/${jobA}/applications/${applicationA}/conversation`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.conversation.id).toBe(conversationA);
    expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
  });

  test('rejects an application from another job even for the same employer', async () => {
    mockPrisma.application.findFirst.mockResolvedValue(null);

    const response = await request(app)
      .post(`/api/employer/jobs/${jobA}/applications/${applicationA}/conversation`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(404);
    expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
  });

  test('lists only conversations scoped to the authenticated employer', async () => {
    mockPrisma.conversation.findMany.mockResolvedValue([conversation()]);
    mockPrisma.message.groupBy.mockResolvedValue([{ conversationId: conversationA, _count: { _all: 2 } }]);

    const response = await request(app)
      .get('/api/employer/conversations?employerId=' + employerB)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.conversations).toHaveLength(1);
    expect(response.body.data.conversations[0].seeker.profilePictureUrl).toBe('/api/seeker/profile/picture');
    expect(response.body.data.conversations[0].unreadCount).toBe(2);
    expect(mockPrisma.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { employerId: employerA } }));
    expect(mockPrisma.message.groupBy).toHaveBeenCalledTimes(1);
    expect(mockPrisma.message.count).not.toHaveBeenCalled();
  });

  test('cannot access another employer conversation', async () => {
    const response = await request(app)
      .get(`/api/employer/conversations/${conversationA}`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerB)}`);

    expect(response.status).toBe(404);
    expect(mockPrisma.conversation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: conversationA, employerId: employerB } }));
  });

  test('lists messages only from an employer-owned conversation', async () => {
    mockPrisma.conversation.findFirst.mockResolvedValue({ id: conversationA });
    mockPrisma.message.findMany.mockResolvedValue([{ id: 'message-1', conversationId: conversationA, senderId: employerA, body: 'Hello', clientMessageId: null, createdAt: new Date(), readAt: null }]);

    const response = await request(app)
      .get(`/api/employer/conversations/${conversationA}/messages`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.messages[0].body).toBe('Hello');
    expect(mockPrisma.conversation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: conversationA, employerId: employerA } }));
  });

  test('rejects sender spoofing and derives sender from the authenticated employer', async () => {
    const spoofed = await request(app)
      .post(`/api/employer/conversations/${conversationA}/messages`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ body: 'Spoofed', senderId: seekerA });

    expect(spoofed.status).toBe(400);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();

    mockPrisma.conversation.findFirst.mockResolvedValue({ id: conversationA });
    const createdMessage = { id: 'message-2', conversationId: conversationA, senderId: employerA, body: 'Hello', clientMessageId: 'client-2', createdAt: new Date(), readAt: null };
    const transaction = {
      message: { create: jest.fn().mockResolvedValue(createdMessage) },
      conversation: { update: jest.fn().mockResolvedValue(conversation()) },
    };
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(transaction));

    const response = await request(app)
      .post(`/api/employer/conversations/${conversationA}/messages`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ body: 'Hello', clientMessageId: 'client-2' });

    expect(response.status).toBe(201);
    expect(response.body.data.message.senderId).toBe(employerA);
    expect(transaction.message.create).toHaveBeenCalledWith({ data: { conversationId: conversationA, senderId: employerA, body: 'Hello', clientMessageId: 'client-2' } });
  });

  test('marks only an employer-owned conversation as read', async () => {
    mockPrisma.conversation.findFirst.mockResolvedValue({ id: conversationA });
    mockPrisma.message.count.mockResolvedValue(0);

    const response = await request(app)
      .patch(`/api/employer/conversations/${conversationA}/read`)
      .set('Authorization', `Bearer ${token('EMPLOYER', employerA)}`)
      .send({ employerId: employerB, seekerId: seekerA });

    expect(response.status).toBe(200);
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { conversationId: conversationA, senderId: { not: employerA }, readAt: null } }));
  });
});
