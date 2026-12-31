-- The background job asks the payment provider about online invoice payments whose message never arrived, the way it
-- already does for subscriptions. It only needs to find them; each is settled as the business it belongs to.
CREATE POLICY worker_scan ON invoice_payment_attempts FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON invoice_payment_attempts TO barakah_worker;
CREATE INDEX invoice_payment_attempts_pending_idx ON invoice_payment_attempts (created_at) WHERE status = 'pending';
