ALTER TABLE "PaypalIntent" ADD COLUMN "paypalPaymentMode" TEXT;

ALTER TABLE "PaypalIntent" ADD CONSTRAINT "PaypalIntent_paypalPaymentMode_check"
CHECK ("paypalPaymentMode" IN ('sandbox', 'live'));

CREATE INDEX "PaypalIntent_paypalPaymentMode_updatedAt_idx"
ON "PaypalIntent"("paypalPaymentMode", "updatedAt");
