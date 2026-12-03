import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { authorizationCodeGrant, buildAuthorizationUrl, discovery } from 'openid-client';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { registerEmailVerificationOnUser } from './emailVerification.service.js';
import { initializeSeekerWallet } from './wallet.service.js';
import { assertCurrentLegalAcceptance, recordLegalAcceptance } from './legalAcceptance.service.js';
import { createAuthenticatedSession } from './authSession.service.js';

const GOOGLE_PROVIDER = 'GOOGLE';
const PENDING_LINK_TTL_MINUTES = 15;
const GOOGLE_OAUTH_SCOPE = 'openid email profile';

const hashValue = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const googleStateCookieName = (state) => `leamjobs_google_state_${hashValue(state).slice(0, 24)}`;
export const googleContinuationCookieName = (pendingId) => `leamjobs_google_completion_${hashValue(pendingId).slice(0, 24)}`;

const ensureGoogleConfig = () => {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
    const error = new Error('Google OAuth is not configured.');
    error.status = 500;
    error.publicMessage = 'Google sign-in is not configured for this environment.';
    throw error;
  }
};

const signPendingContinuation = ({ pendingId, userId, email, role, providerSubject }) => jwt.sign(
  {
    sub: providerSubject,
    pendingId,
    userId,
    email,
    role,
    provider: GOOGLE_PROVIDER,
  },
  env.JWT_SECRET,
  {
    algorithm: 'HS256',
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    expiresIn: '15m',
  },
);

const assertPendingContinuationMatchesRecord = (pending, payload, normalizedEmail) => {
  if (!pending) {
    throw Object.assign(new Error('Google registration session not found.'), { status: 400, publicMessage: 'Your Google sign-up session expired or was already used. Please start again.' });
  }

  if (pending.status !== 'VERIFICATION_PENDING') {
    throw Object.assign(new Error('Google registration session is not active.'), { status: 409, publicMessage: 'Your Google sign-up session is no longer active. Please start again.' });
  }

  if (pending.consumedAt || pending.expiresAt < new Date()) {
    throw Object.assign(new Error('Google registration session expired or already used.'), { status: 400, publicMessage: 'Your Google sign-up session expired or was already used. Please start again.' });
  }

  if (pending.id !== payload.pendingId) {
    throw Object.assign(new Error('Google registration continuation mismatch.'), { status: 400, publicMessage: 'Your Google sign-up session is invalid. Please start again.' });
  }

  if (pending.userId !== payload.userId) {
    throw Object.assign(new Error('Google registration user mismatch.'), { status: 400, publicMessage: 'Your Google sign-up session is invalid. Please start again.' });
  }

  if (pending.provider !== GOOGLE_PROVIDER) {
    throw Object.assign(new Error('Google registration provider mismatch.'), { status: 400, publicMessage: 'Your Google sign-up session is invalid. Please start again.' });
  }

  if (pending.providerSubject && payload.sub && pending.providerSubject !== payload.sub) {
    throw Object.assign(new Error('Google registration subject mismatch.'), { status: 400, publicMessage: 'Your Google sign-up session is invalid. Please start again.' });
  }

  if (pending.intendedRole !== payload.role) {
    throw Object.assign(new Error('Google registration role mismatch.'), { status: 409, publicMessage: 'Google signup role mismatch. Please start again.' });
  }

  if (String(normalizedEmail || '').toLowerCase() !== String(pending.email || '').toLowerCase()) {
    throw Object.assign(new Error('Google registration email mismatch.'), { status: 400, publicMessage: 'Google sign-up email mismatch. Please start again.' });
  }
};

const verifyPendingContinuation = (token) => {
  if (!token) {
    const error = new Error('Google sign-up continuation token is missing.');
    error.status = 400;
    error.publicMessage = 'Your Google sign-up session expired. Please start again.';
    throw error;
  }

  try {
    return jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });
  } catch {
    const error = new Error('Google sign-up continuation token is invalid.');
    error.status = 400;
    error.publicMessage = 'Your Google sign-up session is invalid. Please start again.';
    throw error;
  }
};

const getGoogleConfiguration = async () => {
  ensureGoogleConfig();

  return discovery(new URL(env.GOOGLE_ISSUER || 'https://accounts.google.com'), env.GOOGLE_CLIENT_ID, {
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uris: [env.GOOGLE_REDIRECT_URI],
    response_types: ['code'],
  });
};

const invalidCallbackRequest = () => Object.assign(
  new Error('Invalid Google OAuth callback URL.'),
  {
    status: 400,
    publicMessage: 'Google sign-in could not be completed. Please try again.',
  },
);

const getCallbackParameters = (callbackUrl) => {
  let redirectUrl;
  try {
    redirectUrl = new URL(env.GOOGLE_REDIRECT_URI);
  } catch {
    ensureGoogleConfig();
    throw invalidCallbackRequest();
  }

  if (
    !(callbackUrl instanceof URL)
    || callbackUrl.origin !== redirectUrl.origin
    || callbackUrl.pathname !== redirectUrl.pathname
    || callbackUrl.hash
  ) {
    throw invalidCallbackRequest();
  }

  const parameters = new Map();
  for (const [name, value] of callbackUrl.searchParams) {
    if (parameters.has(name)) throw invalidCallbackRequest();
    parameters.set(name, value);
  }
  return parameters;
};

const normalizeRole = (requestedRole) => {
  if (requestedRole === 'EMPLOYER' || requestedRole === 'SEEKER') return requestedRole;

  const error = new Error('Unsupported Google signup role.');
  error.status = 400;
  error.publicMessage = 'Google signup role is invalid. Please choose a valid account type.';
  throw error;
};

export const startGoogleOAuth = async (requestedRole, legalVersions) => {
  if (legalVersions) assertCurrentLegalAcceptance(legalVersions);
  ensureGoogleConfig();
  const role = normalizeRole(requestedRole);
  const state = crypto.randomBytes(24).toString('hex');
  const browserBinding = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const pending = await prisma.pendingOAuthRegistration.create({
    data: {
      provider: GOOGLE_PROVIDER,
      intendedRole: role,
      acceptedTermsVersion: legalVersions?.acceptedTermsVersion?.trim() || null,
      acceptedPrivacyVersion: legalVersions?.acceptedPrivacyVersion?.trim() || null,
      nonce,
      stateHash: hashValue(`${state}:${browserBinding}`),
      codeVerifier,
      email: '',
      status: 'PENDING',
      expiresAt: new Date(Date.now() + PENDING_LINK_TTL_MINUTES * 60 * 1000),
    },
  });

  const configuration = await getGoogleConfiguration();

  const redirectUrl = buildAuthorizationUrl(configuration, {
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    scope: GOOGLE_OAUTH_SCOPE,
    response_type: 'code',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  return {
    redirectUrl: redirectUrl.toString(),
    pendingId: pending.id,
    stateCookieName: googleStateCookieName(state),
    stateCookieValue: browserBinding,
  };
};

export const handleGoogleCallback = async ({ callbackUrl, browserBinding }) => {
  const callbackParameters = getCallbackParameters(callbackUrl);
  const code = callbackParameters.get('code');
  const state = callbackParameters.get('state');
  const error = callbackParameters.get('error');
  const errorDescription = callbackParameters.get('error_description');

  if (code && error) throw invalidCallbackRequest();

  if (!state || !browserBinding) {
    const invalidState = new Error('Missing Google OAuth state or authorization code.');
    invalidState.status = 400;
    invalidState.publicMessage = 'Google sign-in could not be completed. Please try again.';
    throw invalidState;
  }

  if (!code && !error) {
    const missingCode = new Error('Missing Google OAuth authorization code.');
    missingCode.status = 400;
    missingCode.publicMessage = 'Google sign-in could not be completed. Please try again.';
    throw missingCode;
  }

  const pending = await prisma.pendingOAuthRegistration.findFirst({
    where: {
      stateHash: hashValue(`${state}:${browserBinding}`),
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  });

  if (!pending) {
    const invalidState = new Error('Invalid or expired Google OAuth state.');
    invalidState.status = 400;
    invalidState.publicMessage = 'Your Google sign-in session expired. Please try again.';
    throw invalidState;
  }

  if (error) {
    const googleError = new Error(errorDescription || 'Google authentication failed.');
    googleError.status = 400;
    googleError.publicMessage = 'Google authentication failed. Please try again.';
    throw googleError;
  }

  if (!pending.nonce || !pending.codeVerifier) {
    const invalidPending = new Error('Google OAuth pending registration is missing security checks.');
    invalidPending.status = 400;
    invalidPending.publicMessage = 'Your Google sign-in session is invalid. Please start again.';
    throw invalidPending;
  }

  const configuration = await getGoogleConfiguration();
  let tokenSet;
  try {
    tokenSet = await authorizationCodeGrant(
      configuration,
      callbackUrl,
      {
        expectedState: state,
        expectedNonce: pending.nonce,
        pkceCodeVerifier: pending.codeVerifier,
      },
    );
  } catch (callbackError) {
    const codeExchangeError = new Error('Google authorization code exchange failed.');
    codeExchangeError.status = 400;
    codeExchangeError.publicMessage = 'Google identity verification failed. Please try again.';
    throw codeExchangeError;
  }

  const claims = tokenSet.claims();
  const providerSubject = String(claims.sub || '').trim();
  const normalizedEmail = String(claims.email || '').trim().toLowerCase();
  const googleEmailVerified = claims.email_verified === true;

  if (!providerSubject || !normalizedEmail) {
    const invalidIdentity = new Error('Google did not return a valid identity.');
    invalidIdentity.status = 400;
    invalidIdentity.publicMessage = 'Google account information could not be verified.';
    throw invalidIdentity;
  }

  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    const invalidIssuer = new Error('Unexpected Google issuer.');
    invalidIssuer.status = 400;
    invalidIssuer.publicMessage = 'Google identity verification failed.';
    throw invalidIssuer;
  }

  if (claims.aud !== env.GOOGLE_CLIENT_ID) {
    const invalidAudience = new Error('Unexpected Google audience.');
    invalidAudience.status = 400;
    invalidAudience.publicMessage = 'Google identity verification failed.';
    throw invalidAudience;
  }

  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
    const expiredToken = new Error('Google token expired.');
    expiredToken.status = 400;
    expiredToken.publicMessage = 'Google identity verification expired. Please try again.';
    throw expiredToken;
  }

  if (!googleEmailVerified) {
    const unverifiedEmail = new Error('Google email address is not verified.');
    unverifiedEmail.status = 401;
    unverifiedEmail.publicMessage = 'Google could not verify your email address. Please use a verified Google account or choose an account type to sign in.';
    unverifiedEmail.oauthErrorCode = 'GOOGLE_EMAIL_UNVERIFIED';
    throw unverifiedEmail;
  }

  const callbackResult = await prisma.$transaction(async (transaction) => {
    const existingOAuthAccount = await transaction.oAuthAccount.findUnique({
      where: {
        provider_providerSubject: {
          provider: GOOGLE_PROVIDER,
          providerSubject,
        },
      },
      include: { user: true },
    });

    if (existingOAuthAccount) {
      const existingUser = existingOAuthAccount.user;
      const storedEmail = String(existingOAuthAccount.email || existingUser?.email || '').trim().toLowerCase();
      const storedSubject = String(existingOAuthAccount.providerSubject || '').trim();

      if (!existingUser) {
        const identityMismatch = new Error('This Google account is linked to a missing LeamJobs user.');
        identityMismatch.status = 409;
        identityMismatch.publicMessage = 'This Google account is linked to an invalid LeamJobs identity. Please sign in with your existing account or start again.';
        throw identityMismatch;
      }

      if (existingOAuthAccount.provider !== GOOGLE_PROVIDER || storedSubject !== providerSubject) {
        const identityMismatch = new Error('This Google account identity does not match the stored LeamJobs identity.');
        identityMismatch.status = 409;
        identityMismatch.publicMessage = 'This Google account identity is invalid. Please start again.';
        throw identityMismatch;
      }

      if (storedEmail && storedEmail !== normalizedEmail) {
        const identityMismatch = new Error('This Google account email does not match the associated LeamJobs identity.');
        identityMismatch.status = 409;
        identityMismatch.publicMessage = 'This Google account is already linked to a different email address.';
        throw identityMismatch;
      }

      if (existingUser.email && String(existingUser.email).trim().toLowerCase() !== normalizedEmail) {
        const identityMismatch = new Error('This Google account is linked to a different LeamJobs email.');
        identityMismatch.status = 409;
        identityMismatch.publicMessage = 'This Google account is already linked to a different email address.';
        throw identityMismatch;
      }

      if (existingUser.role !== pending.intendedRole) {
        const roleMismatch = new Error('This Google account is already linked to a different LeamJobs role.');
        roleMismatch.status = 409;
        roleMismatch.publicMessage = 'This Google account is already linked to a different account role.';
        if (existingUser.role === 'SEEKER' || existingUser.role === 'EMPLOYER') {
          roleMismatch.oauthErrorCode = 'ROLE_MISMATCH';
          roleMismatch.existingRole = existingUser.role;
        }
        throw roleMismatch;
      }

      await transaction.pendingOAuthRegistration.update({
        where: { id: pending.id },
        data: {
          providerSubject,
          email: normalizedEmail,
          userId: existingUser.id,
          status: 'VERIFICATION_PENDING',
        },
      });

      return {
        pendingId: pending.id,
        email: normalizedEmail,
        role: existingUser.role,
        userId: existingUser.id,
        continuationToken: signPendingContinuation({
          pendingId: pending.id,
          userId: existingUser.id,
          email: normalizedEmail,
          role: existingUser.role,
          providerSubject,
        }),
      };
    }

    const existingUserByEmail = await transaction.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existingUserByEmail) {
      const emailConflict = new Error('This email is already associated with a LeamJobs account.');
      emailConflict.status = 409;
      emailConflict.publicMessage = 'This email is already associated with a LeamJobs account. Please sign in to link Google or use a different email.';
      emailConflict.oauthErrorCode = 'EMAIL_ALREADY_REGISTERED';
      emailConflict.existingRole = existingUserByEmail.role;
      throw emailConflict;
    }

    const legalVersions = {
      termsAccepted: true,
      privacyAccepted: true,
      acceptedTermsVersion: pending.acceptedTermsVersion,
      acceptedPrivacyVersion: pending.acceptedPrivacyVersion,
    };
    assertCurrentLegalAcceptance(legalVersions);

    let createdUser;
    try {
      createdUser = await transaction.user.create({
        data: {
          email: normalizedEmail,
          firstName: String(claims.given_name || '').trim() || 'Google',
          lastName: String(claims.family_name || '').trim() || 'User',
          passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12),
          role: pending.intendedRole,
          isActive: googleEmailVerified,
          isVerified: googleEmailVerified,
        },
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        const canonicalUser = await transaction.user.findUnique({
          where: { email: normalizedEmail },
        });
        if (canonicalUser) {
          const emailConflict = new Error('This email is already associated with a LeamJobs account.');
          emailConflict.status = 409;
          emailConflict.publicMessage = 'This email is already associated with a LeamJobs account. Please sign in to link Google or use a different email.';
          emailConflict.oauthErrorCode = 'EMAIL_ALREADY_REGISTERED';
          emailConflict.existingRole = canonicalUser.role;
          throw emailConflict;
        }
      }
      throw error;
    }

    if (createdUser.role === 'SEEKER') {
      await initializeSeekerWallet(transaction, createdUser.id);
    }
    await recordLegalAcceptance(transaction, createdUser.id, legalVersions, 'GOOGLE');

    try {
      await transaction.oAuthAccount.create({
        data: {
          provider: GOOGLE_PROVIDER,
          providerSubject,
          email: normalizedEmail,
          userId: createdUser.id,
          firstName: String(claims.given_name || '').trim() || null,
          lastName: String(claims.family_name || '').trim() || null,
          pictureUrl: String(claims.picture || '').trim() || null,
        },
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        const canonicalAccount = await transaction.oAuthAccount.findUnique({
          where: {
            provider_providerSubject: {
              provider: GOOGLE_PROVIDER,
              providerSubject,
            },
          },
          include: { user: true },
        });

        if (canonicalAccount) {
          if (canonicalAccount.user.role !== pending.intendedRole) {
            const roleMismatch = new Error('This Google account is already linked to a different LeamJobs role.');
            roleMismatch.status = 409;
            roleMismatch.publicMessage = 'This Google account is already linked to a different account role.';
            if (canonicalAccount.user.role === 'SEEKER' || canonicalAccount.user.role === 'EMPLOYER') {
              roleMismatch.oauthErrorCode = 'ROLE_MISMATCH';
              roleMismatch.existingRole = canonicalAccount.user.role;
            }
            throw roleMismatch;
          }

          await transaction.pendingOAuthRegistration.update({
            where: { id: pending.id },
            data: {
              providerSubject,
              email: normalizedEmail,
              userId: canonicalAccount.userId,
              status: 'VERIFICATION_PENDING',
            },
          });

          return {
            pendingId: pending.id,
            email: normalizedEmail,
            role: canonicalAccount.user.role,
            userId: canonicalAccount.userId,
            continuationToken: signPendingContinuation({
              pendingId: pending.id,
              userId: canonicalAccount.userId,
              email: normalizedEmail,
              role: canonicalAccount.user.role,
              providerSubject,
            }),
          };
        }
      }
      throw error;
    }

    if (!googleEmailVerified) {
      await registerEmailVerificationOnUser(createdUser);
    }

    await transaction.pendingOAuthRegistration.update({
      where: { id: pending.id },
      data: {
        providerSubject,
        email: normalizedEmail,
        userId: createdUser.id,
        status: 'VERIFICATION_PENDING',
      },
    });

    return {
      pendingId: pending.id,
      email: normalizedEmail,
      role: createdUser.role,
      userId: createdUser.id,
      continuationToken: signPendingContinuation({
        pendingId: pending.id,
        userId: createdUser.id,
        email: normalizedEmail,
        role: createdUser.role,
        providerSubject,
      }),
    };
  });

  return callbackResult;
};

export const getGoogleRegistrationStatus = async ({ pendingId, continuationToken }) => {
  if (!pendingId || !continuationToken) {
    throw Object.assign(new Error('Google sign-up status is missing.'), {
      status: 400,
      publicMessage: 'Your Google sign-up session is incomplete or expired. Please start again.',
    });
  }

  const payload = verifyPendingContinuation(continuationToken);
  const pending = await prisma.pendingOAuthRegistration.findUnique({
    where: { id: pendingId },
  });
  assertPendingContinuationMatchesRecord(pending, payload, payload.email);

  const user = await prisma.user.findUnique({
    where: { id: pending.userId },
    select: {
      id: true,
      email: true,
      role: true,
      isVerified: true,
      isActive: true,
      employerProfile: { select: { companyName: true } },
      phone: true,
    },
  });

  if (!user) {
    throw Object.assign(new Error('Google registration user is missing.'), {
      status: 400,
      publicMessage: 'Your Google sign-up session is incomplete or expired. Please start again.',
    });
  }

  return {
    email: user.email,
    role: user.role,
    isVerified: Boolean(user.isVerified),
    isActive: Boolean(user.isActive),
    requiresEmailVerification: !user.isVerified || !user.isActive,
    requiresEmployerProfile: user.role === 'EMPLOYER'
      && (!user.employerProfile?.companyName?.trim() || !user.phone?.trim()),
  };
};

export const completeGoogleRegistration = async ({ pendingId, continuationToken, email }) => {
  if (!pendingId || !continuationToken) {
    const error = new Error('Missing Google registration continuation data.');
    error.status = 400;
    error.publicMessage = 'Your Google sign-up session is incomplete. Please start again.';
    throw error;
  }

  const payload = verifyPendingContinuation(continuationToken);
  const normalizedEmail = String(email || payload.email || '').trim().toLowerCase();

  const pending = await prisma.pendingOAuthRegistration.findUnique({
    where: { id: pendingId },
    include: { user: true },
  });

  assertPendingContinuationMatchesRecord(pending, payload, normalizedEmail);

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      role: true,
      isActive: true,
      isVerified: true,
      phone: true,
    },
  });

  if (!user) {
    const error = new Error('Google registration user is missing.');
    error.status = 400;
    error.publicMessage = 'Google sign-up could not be completed. Please start again.';
    throw error;
  }

  if (!user.isVerified || !user.isActive) {
    const error = new Error('Please verify your email address before completing Google signup.');
    error.status = 403;
    error.publicMessage = 'Please verify your email address before completing Google signup.';
    throw error;
  }

  if (pending.intendedRole !== user.role) {
    const error = new Error('Google registration role mismatch.');
    error.status = 409;
    error.publicMessage = 'Google signup role mismatch. Please start again.';
    throw error;
  }

  const { finalizedUser, token, refreshToken, expiresAt } = await prisma.$transaction(async (transaction) => {
    const consumed = await transaction.pendingOAuthRegistration.updateMany({
      where: {
        id: pendingId,
        consumedAt: null,
        expiresAt: { gt: new Date() },
        userId: user.id,
        intendedRole: pending.intendedRole,
      },
      data: {
        consumedAt: new Date(),
        status: 'COMPLETED',
        userId: user.id,
      },
    });

    if (consumed.count !== 1) {
      const error = new Error('This Google registration has already been completed.');
      error.status = 409;
      error.publicMessage = 'This Google sign-up session has already been completed.';
      throw error;
    }

    const completedUser = await transaction.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        role: true,
        isActive: true,
        isVerified: true,
        createdAt: true,
      },
    });
    const session = await createAuthenticatedSession(completedUser, transaction);
    return { finalizedUser: completedUser, ...session };
  });

  return {
    token,
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    user: finalizedUser,
  };
};
