import { Router } from 'express';
import { acceptAdminInvitationController, acceptCurrentLegalDocuments, forgotPassword, googleCallbackController, googleCompleteController, googleRegistrationStatusController, googleStartController, googleVerifyEmailController, legalAcceptanceStatus, login, logout, me, refreshSession, register, resendEmailVerificationController, resetPasswordController, verifyEmailController, requireRefreshRequestOrigin } from '../controllers/auth.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { validateAdminInvitationAcceptance, validateGoogleComplete, validateGoogleStart, validateGoogleStatus, validateGoogleVerifyEmail, validateLegalAcceptance, validateLogin, validateRegistration, validateResendEmailVerification, validateVerifyEmail } from '../validators/auth.validation.js';
import { validateForgotPassword, validateResetPassword } from '../validators/passwordReset.validation.js';
import { getPreferences, unsubscribe, updatePreferences } from '../controllers/emailPreference.controller.js';
import { validateEmailPreferenceUpdate } from '../validators/emailPreference.validation.js';
import { authRateLimiters } from '../middleware/authRateLimit.middleware.js';

const authRouter = Router();

authRouter.post('/register', authRateLimiters.register, validateRegistration, register);
authRouter.post('/admin-invitations/accept', authRateLimiters.adminInvitationAccept, validateAdminInvitationAcceptance, acceptAdminInvitationController);
authRouter.get('/legal-acceptances', authenticate, legalAcceptanceStatus);
authRouter.post('/legal-acceptances', authenticate, validateLegalAcceptance, acceptCurrentLegalDocuments);
authRouter.get('/google/start', authRateLimiters.googleStart, validateGoogleStart, googleStartController);
authRouter.get('/google/callback', authRateLimiters.googleCallback, googleCallbackController);
authRouter.get('/google/complete/status', authRateLimiters.googleComplete, validateGoogleStatus, googleRegistrationStatusController);
authRouter.post('/google/complete/verify-email', authRateLimiters.googleComplete, validateGoogleVerifyEmail, googleVerifyEmailController);
authRouter.post('/google/complete', authRateLimiters.googleComplete, validateGoogleComplete, googleCompleteController);
authRouter.post('/verify-email', authRateLimiters.verifyEmail, validateVerifyEmail, verifyEmailController);
authRouter.post('/verify-email/resend', authRateLimiters.resendEmailVerification, validateResendEmailVerification, resendEmailVerificationController);
authRouter.post('/login', authRateLimiters.login, validateLogin, login);
authRouter.post('/logout', authenticate, logout);
authRouter.post('/refresh/:sessionId', authRateLimiters.refresh, requireRefreshRequestOrigin, refreshSession);
authRouter.post('/forgot-password', authRateLimiters.forgotPassword, validateForgotPassword, forgotPassword);
authRouter.post('/reset-password', authRateLimiters.resetPassword, validateResetPassword, resetPasswordController);
authRouter.get('/email-preferences', authenticate, getPreferences);
authRouter.patch('/email-preferences', authenticate, validateEmailPreferenceUpdate, updatePreferences);
authRouter.get('/unsubscribe', unsubscribe);
authRouter.get('/me', authenticate, me);

export default authRouter;
