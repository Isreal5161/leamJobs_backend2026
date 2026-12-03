import { prisma } from '../config/database.js';
import { randomUUID } from 'node:crypto';
import { createObjectKey, deleteObject, readObject, uploadObject } from './storage/storage.service.js';
import { hasEntitlement, resolveEffectiveEntitlements } from './subscriptionEntitlement.service.js';
import {
  canUsePaidAvailability,
  expireBasicAvailabilityForUser,
  getAvailabilityIntroExpiry,
} from './seekerAvailability.service.js';
import { isAdvancedCvTemplate } from '../utils/cvTemplates.js';

const profileSelect = {
  id: true,
  userId: true,
  country: true,
  state: true,
  city: true,
  professionalTitle: true,
  location: true,
  skills: true,
  bio: true,
  education: true,
  experience: true,
  certifications: true,
  languages: true,
  projects: true,
  cvTemplate: true,
  linkedinUrl: true,
  website: true,
  resumeUrl: true,
  resumeObjectKey: true,
  profilePictureUrl: true,
  profilePictureKey: true,
  availability: true,
  availabilityIntroStartedAt: true,
  createdAt: true,
  updatedAt: true,
};

const normalizeSkills = (skills = []) => {
  if (!Array.isArray(skills)) return [];

  const uniqueSkills = [...new Set(skills.map((skill) => String(skill).trim()).filter(Boolean))];
  return uniqueSkills;
};

const normalizeLanguages = (languages = []) => {
  if (!Array.isArray(languages)) return [];

  const seen = new Set();
  return languages.reduce((normalized, language) => {
    const name = String(language.name ?? '').trim();
    const proficiency = String(language.proficiency ?? '').trim();
    const key = name.toLocaleLowerCase();

    if (!name || seen.has(key)) return normalized;

    seen.add(key);
    normalized.push({ id: String(language.id ?? '').trim() || randomUUID(), name, proficiency });
    return normalized;
  }, []);
};

const normalizeProjects = (projects = []) => {
  if (!Array.isArray(projects)) return [];

  return projects.map((project) => {
    const seenTechnologies = new Set();
    const technologies = (Array.isArray(project.technologies) ? project.technologies : [])
      .map((technology) => String(technology).trim())
      .filter((technology) => {
        const key = technology.toLocaleLowerCase();
        if (!technology || seenTechnologies.has(key)) return false;
        seenTechnologies.add(key);
        return true;
      });

    return {
      id: String(project.id ?? '').trim() || randomUUID(),
      name: String(project.name ?? '').trim(),
      description: String(project.description ?? '').trim(),
      technologies,
      projectUrl: String(project.projectUrl ?? '').trim(),
      githubUrl: String(project.githubUrl ?? '').trim(),
      startDate: String(project.startDate ?? '').trim(),
      endDate: String(project.endDate ?? '').trim(),
    };
  });
};

const formatLocation = ({ city, state, country }) => {
  const parts = [city, state, country].map((value) => String(value ?? '').trim()).filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
};

const splitFullName = (fullName) => {
  const name = String(fullName ?? '').trim();

  if (!name) {
    return { firstName: '', lastName: '' };
  }

  const parts = name.split(/\s+/).filter(Boolean);

  if (parts.length === 0) {
    return { firstName: '', lastName: '' };
  }

  if (parts.length === 1) {
    return { firstName: parts[0], lastName: '' };
  }

  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
};

const calculateOnboardingComplete = (profile) => {
  if (!profile) {
    return false;
  }

  const requiredValues = [profile.country, profile.state, profile.city, profile.professionalTitle];
  const hasRequiredValues = requiredValues.every((value) => String(value ?? '').trim().length > 0);
  const skills = Array.isArray(profile.skills) ? profile.skills : [];
  const hasSkills = skills.some((skill) => String(skill ?? '').trim().length > 0);

  return hasRequiredValues && hasSkills;
};

export const getSeekerProfileForUser = async (userId) => {
  await expireBasicAvailabilityForUser(userId, prisma);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      seekerProfile: { select: profileSelect },
    },
  });

  if (!user) {
    throw new Error('User not found');
  }

  const profile = user.seekerProfile ?? null;
  const normalizedProfile = profile ? {
    id: profile.id,
    country: profile.country,
    state: profile.state,
    city: profile.city,
    professionalTitle: profile.professionalTitle,
    location: profile.location,
    skills: profile.skills ?? [],
    availability: profile.availability ?? 'NOT_AVAILABLE',
    availabilityIntroStartedAt: profile.availabilityIntroStartedAt ?? null,
    availabilityIntroExpiresAt: getAvailabilityIntroExpiry(profile.availabilityIntroStartedAt),
    bio: profile.bio ?? null,
    education: profile.education ?? null,
    experience: profile.experience ?? null,
    certifications: profile.certifications ?? null,
    languages: profile.languages ?? null,
    projects: profile.projects ?? null,
    cvTemplate: profile.cvTemplate ?? null,
    linkedinUrl: profile.linkedinUrl ?? null,
    website: profile.website ?? null,
    resumeUrl: profile.resumeUrl ?? null,
    profilePictureUrl: profile.profilePictureUrl ?? null,
  } : {
    id: null,
    country: null,
    state: null,
    city: null,
    professionalTitle: null,
    location: null,
    skills: [],
    availability: 'NOT_AVAILABLE',
    availabilityIntroStartedAt: null,
    availabilityIntroExpiresAt: null,
    bio: null,
    education: null,
    experience: null,
    certifications: null,
    languages: null,
    projects: null,
    cvTemplate: null,
    linkedinUrl: null,
    website: null,
    resumeUrl: null,
    profilePictureUrl: null,
  };

  return {
    user: {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
    },
    profile: normalizedProfile,
    onboardingComplete: calculateOnboardingComplete(normalizedProfile),
  };
};

const upsertSeekerProfileWithClient = async (client, userId, payload, availabilityIntroStartedAt) => {
  const hasExplicitNameParts = payload.firstName !== undefined || payload.lastName !== undefined;
  const hasFullName = payload.fullName !== undefined;
  const hasPhone = payload.phone !== undefined;

  if (hasFullName || hasExplicitNameParts || hasPhone) {
    const userUpdate = {};
    if (hasFullName || hasExplicitNameParts) {
      const fullNameInput = hasFullName
        ? payload.fullName
        : `${payload.firstName ?? ''} ${payload.lastName ?? ''}`.trim();

      const { firstName, lastName } = splitFullName(fullNameInput);
      userUpdate.firstName = payload.firstName !== undefined ? payload.firstName.trim() || null : firstName || undefined;
      userUpdate.lastName = payload.lastName !== undefined ? payload.lastName.trim() || null : lastName || undefined;
    }

    if (hasPhone) {
      userUpdate.phone = payload.phone?.trim() || null;
    }

    await client.user.update({ where: { id: userId }, data: userUpdate });
  }

  const hasProfileDetails = ['country', 'state', 'city', 'professionalTitle', 'skills']
    .some((field) => payload[field] !== undefined);
  const normalizedPayload = hasProfileDetails ? {
    country: payload.country?.trim() || null,
    state: payload.state?.trim() || null,
    city: payload.city?.trim() || null,
    professionalTitle: payload.professionalTitle?.trim() || null,
    skills: normalizeSkills(payload.skills),
  } : {};
  const location = hasProfileDetails ? formatLocation(normalizedPayload) : undefined;
  const availability = payload.availability;

  const profile = await client.seekerProfile.upsert({
    where: { userId },
    update: {
      ...normalizedPayload,
      ...(availability !== undefined ? { availability } : {}),
      ...(availabilityIntroStartedAt !== undefined ? { availabilityIntroStartedAt } : {}),
      ...(hasProfileDetails ? { location } : {}),
      updatedAt: new Date(),
    },
    create: {
      userId,
      ...normalizedPayload,
      ...(availability !== undefined ? { availability } : {}),
      ...(availabilityIntroStartedAt !== undefined ? { availabilityIntroStartedAt } : {}),
      ...(hasProfileDetails ? { location } : {}),
    },
    select: profileSelect,
  });

  return {
    id: profile.id,
    country: profile.country,
    state: profile.state,
    city: profile.city,
    professionalTitle: profile.professionalTitle,
    location: profile.location,
    skills: profile.skills ?? [],
    availability: profile.availability ?? 'NOT_AVAILABLE',
    availabilityIntroStartedAt: profile.availabilityIntroStartedAt ?? null,
    availabilityIntroExpiresAt: getAvailabilityIntroExpiry(profile.availabilityIntroStartedAt),
    bio: profile.bio ?? null,
    education: profile.education ?? null,
    experience: profile.experience ?? null,
    certifications: profile.certifications ?? null,
    languages: profile.languages ?? null,
    projects: profile.projects ?? null,
    cvTemplate: profile.cvTemplate ?? null,
    linkedinUrl: profile.linkedinUrl ?? null,
    website: profile.website ?? null,
    resumeUrl: profile.resumeUrl ?? null,
    profilePictureUrl: profile.profilePictureUrl ?? null,
  };
};

export const upsertSeekerProfileForUser = async (userId, payload) => {
  if (payload.availability === undefined) {
    return upsertSeekerProfileWithClient(prisma, userId, payload);
  }

  const outcome = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const entitlementState = await resolveEffectiveEntitlements(userId, transaction);
    const existingProfile = await transaction.seekerProfile.findUnique({
      where: { userId },
      select: { availability: true, availabilityIntroStartedAt: true },
    });

    let availabilityIntroStartedAt = existingProfile?.availabilityIntroStartedAt ?? undefined;
    let deniedCode;
    const now = new Date();
    if (!canUsePaidAvailability(entitlementState.planKey) && payload.availability !== 'NOT_AVAILABLE') {
      if (existingProfile?.availability && existingProfile.availability !== 'NOT_AVAILABLE' && !availabilityIntroStartedAt) {
        await transaction.seekerProfile.updateMany({
          where: { userId, availability: { in: ['AVAILABLE_NOW', 'AVAILABLE_SOON'] } },
          data: { availability: 'NOT_AVAILABLE' },
        });
        deniedCode = 'BASIC_AVAILABILITY_REACTIVATION_REQUIRED';
      } else if (availabilityIntroStartedAt && now >= getAvailabilityIntroExpiry(availabilityIntroStartedAt)) {
        await transaction.seekerProfile.updateMany({
          where: { userId, availability: { in: ['AVAILABLE_NOW', 'AVAILABLE_SOON'] } },
          data: { availability: 'NOT_AVAILABLE' },
        });
        deniedCode = 'BASIC_AVAILABILITY_ALLOWANCE_EXPIRED';
      } else if (!availabilityIntroStartedAt) {
        availabilityIntroStartedAt = now;
      }
    }

    if (deniedCode) return { deniedCode };
    const profile = await upsertSeekerProfileWithClient(
      transaction,
      userId,
      payload,
      availabilityIntroStartedAt,
    );
    return { profile };
  });

  if (outcome.deniedCode) {
    const error = new Error(outcome.deniedCode === 'BASIC_AVAILABILITY_ALLOWANCE_EXPIRED'
      ? 'Your one-time 10-day Basic availability allowance has ended. Upgrade to Professional or Premium to use availability again.'
      : 'Your paid availability access has ended. Set your availability to Not Currently Available, then activate it again to begin your one-time 10-day Basic allowance.');
    error.status = 403;
    error.publicCode = outcome.deniedCode;
    error.publicMessage = error.message;
    throw error;
  }

  return outcome.profile;
};

export const updateSeekerCVForUser = async (userId, payload) => {
  const normalizedPayload = {};

  if (payload.cvTemplate !== undefined && isAdvancedCvTemplate(payload.cvTemplate)) {
    const canUseAdvancedCv = await hasEntitlement(userId, 'ADVANCED_CV');
    if (!canUseAdvancedCv) {
      const error = new Error('This CV presentation requires an active Advanced CV entitlement.');
      error.status = 403;
      throw error;
    }
  }

  if (payload.bio !== undefined) {
    normalizedPayload.bio = payload.bio ? payload.bio.trim() || null : null;
  }

  if (payload.education !== undefined) {
    normalizedPayload.education = payload.education ?? null;
  }

  if (payload.experience !== undefined) {
    normalizedPayload.experience = payload.experience ?? null;
  }

  if (payload.certifications !== undefined) {
    normalizedPayload.certifications = payload.certifications ?? null;
  }

  if (payload.languages !== undefined) {
    normalizedPayload.languages = payload.languages === null ? null : normalizeLanguages(payload.languages);
  }

  if (payload.projects !== undefined) {
    normalizedPayload.projects = payload.projects === null ? null : normalizeProjects(payload.projects);
  }

  if (payload.linkedinUrl !== undefined) {
    normalizedPayload.linkedinUrl = payload.linkedinUrl ? payload.linkedinUrl.trim() || null : null;
  }

  if (payload.website !== undefined) {
    normalizedPayload.website = payload.website ? payload.website.trim() || null : null;
  }

  if (payload.cvTemplate !== undefined) {
    normalizedPayload.cvTemplate = payload.cvTemplate ?? null;
  }

  const profile = await prisma.seekerProfile.upsert({
    where: { userId },
    update: {
      ...normalizedPayload,
      updatedAt: new Date(),
    },
    create: {
      userId,
      ...normalizedPayload,
    },
    select: profileSelect,
  });

  return {
    id: profile.id,
    bio: profile.bio ?? null,
    education: profile.education ?? null,
    experience: profile.experience ?? null,
    certifications: profile.certifications ?? null,
    languages: profile.languages ?? null,
    projects: profile.projects ?? null,
    linkedinUrl: profile.linkedinUrl ?? null,
    website: profile.website ?? null,
    cvTemplate: profile.cvTemplate ?? null,
  };
};

const fileProfileSelect = {
  id: true,
  profilePictureUrl: true,
  profilePictureKey: true,
  resumeUrl: true,
  resumeObjectKey: true,
};

const updateStoredFile = async ({ userId, category, extension, file, urlField, keyField, deleteExistingObject = true }) => {
  const current = await prisma.seekerProfile.findUnique({
    where: { userId },
    select: fileProfileSelect,
  });
  const objectKey = createObjectKey({ userId, category, extension });

  await uploadObject({ objectKey, buffer: file.buffer });

  try {
    const profile = await prisma.seekerProfile.upsert({
      where: { userId },
      update: { [urlField]: `/api/seeker/profile/${category}`, [keyField]: objectKey, updatedAt: new Date() },
      create: { userId, [urlField]: `/api/seeker/profile/${category}`, [keyField]: objectKey },
      select: fileProfileSelect,
    });

    if (deleteExistingObject) {
      await deleteObject(current?.[keyField]);
    }

    return profile;
  } catch (error) {
    await deleteObject(objectKey);
    throw error;
  }
};

export const updateSeekerProfilePictureForUser = (userId, file, extension) =>
  updateStoredFile({
    userId,
    category: 'picture',
    extension,
    file,
    urlField: 'profilePictureUrl',
    keyField: 'profilePictureKey',
  });

export const updateSeekerResumeForUser = (userId, file, extension) =>
  updateStoredFile({
    userId,
    category: 'resume',
    extension,
    file,
    urlField: 'resumeUrl',
    keyField: 'resumeObjectKey',
    deleteExistingObject: false,
  });

const deleteStoredFile = async ({ userId, urlField, keyField }) => {
  const profile = await prisma.seekerProfile.findUnique({
    where: { userId },
    select: fileProfileSelect,
  });

  if (!profile?.[keyField]) return null;

  await prisma.seekerProfile.update({
    where: { userId },
    data: { [urlField]: null, [keyField]: null, updatedAt: new Date() },
    select: fileProfileSelect,
  });
  await deleteObject(profile[keyField]);
  return { [urlField]: null, [keyField]: null };
};

export const deleteSeekerProfilePictureForUser = (userId) =>
  deleteStoredFile({ userId, urlField: 'profilePictureUrl', keyField: 'profilePictureKey' });

export const deleteSeekerResumeForUser = (userId) =>
  deleteStoredFile({ userId, urlField: 'resumeUrl', keyField: 'resumeObjectKey' });

export const readSeekerFileForUser = async (userId, keyField) => {
  const profile = await prisma.seekerProfile.findUnique({
    where: { userId },
    select: fileProfileSelect,
  });
  const objectKey = profile?.[keyField];
  if (!objectKey) return null;
  return { buffer: await readObject(objectKey), objectKey };
};
