import { env } from '../config/env.js';
import { FlutterwaveReturnError, reconcileFlutterwaveReturn } from '../services/flutterwaveReturn.service.js';
import { verifyFlutterwaveReturnState } from '../utils/flutterwaveReturnUrl.js';

const queryValue = (value) => typeof value === 'string' ? value.trim() : '';

export const flutterwavePaymentReturn = async (req, res, next) => {
  const providerReference = queryValue(req.query.providerReference);
  const transactionReference = queryValue(req.query.tx_ref) || queryValue(req.query.reference);
  const resolvedReference = transactionReference || providerReference;
  const state = queryValue(req.query.state);
  const returnStatus = queryValue(req.query.status).toLowerCase();
  if (!resolvedReference
    || (providerReference && transactionReference && providerReference !== transactionReference)
    || !verifyFlutterwaveReturnState(resolvedReference, state)) {
    return res.status(400).json({ success: false, message: 'Payment return could not be matched. Sign in to check payment status.' });
  }

  const transactionId = queryValue(req.query.transaction_id) || queryValue(req.query.transactionId);
  try {
    const result = await reconcileFlutterwaveReturn({
      providerReference: resolvedReference,
      transactionId: /^\d{1,32}$/.test(transactionId) ? transactionId : undefined,
      returnStatus: ['successful', 'failed', 'cancelled', 'canceled'].includes(returnStatus)
        ? returnStatus
        : 'unknown',
      requestId: req.id,
    });
    const frontendBaseUrl = env.FRONTEND_URL_PROD || env.FRONTEND_URL;
    if (!frontendBaseUrl) {
      return res.status(202).json({ success: true, message: 'Payment status is being reconciled. Sign in to check the result.' });
    }
    return res.redirect(303, new URL(result.redirectPath, frontendBaseUrl).toString());
  } catch (error) {
    if (error instanceof FlutterwaveReturnError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    return next(error);
  }
};
