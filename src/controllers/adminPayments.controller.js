import { listAdminPayments, reconcileAdminFlutterwavePayment } from '../services/adminPayments.service.js';
import { listAdminConversionOperations } from '../services/conversionOperation.service.js';

export const listAdminPaymentsController = async (req, res, next) => {
  try {
    return res.status(200).json({ success: true, data: await listAdminPayments(req.validatedQuery) });
  } catch (error) {
    return next(error);
  }
};

export const reconcileAdminFlutterwavePaymentController = async (req, res, next) => {
  try {
    return res.status(200).json({
      success: true,
      data: await reconcileAdminFlutterwavePayment({
        paymentId: req.validatedParams.paymentId,
        requestId: req.id,
      }),
    });
  } catch (error) {
    return next(error);
  }
};

export const listAdminConversionOperationsController = async (req, res, next) => {
  try {
    return res.status(200).json({
      success: true,
      data: await listAdminConversionOperations(req.validatedConversionQuery),
    });
  } catch (error) {
    return next(error);
  }
};