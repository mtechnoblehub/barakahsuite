// Shared SQL for what customers have really paid: payments less refunds, and who counts as a paying customer.

/** What has been given back on one payment. */
export const refundedOn = (paymentId: string) =>
  `COALESCE((SELECT SUM(rf.amount) FROM billing_refunds rf WHERE rf.payment_id = ${paymentId}), 0)`;

/** Payments, and refunds as negative amounts on the day the money went back. `n` counts payments only. */
export const MONEY_IN = `(
  SELECT bp.tenant_id, bp.invoice_id, bp.amount, bp.paid_at, 1 AS n FROM billing_payments bp
  UNION ALL
  SELECT rf.tenant_id, bp.invoice_id, -rf.amount, rf.refunded_at, 0
    FROM billing_refunds rf JOIN billing_payments bp ON bp.id = rf.payment_id)`;

/** Whether a business has paid at least once and not had it all refunded. */
export const hasPaid = (tenantId: string) =>
  `EXISTS (SELECT 1 FROM settlements st WHERE st.tenant_id = ${tenantId} AND st.amount_paid > ${refundedOn('st.payment_id')})`;

/** Whether a subscription is running on a plan that costs money. The free plan is "active" too, and never ends. */
export const onPaidPlan = (sub: string) =>
  `(${sub}.status = 'active' AND EXISTS (SELECT 1 FROM plan_versions fv JOIN plans fp ON fp.id = fv.plan_id
      WHERE fv.id = ${sub}.plan_version_id AND fp.tier NOT IN ('free', 'demo')))`;
