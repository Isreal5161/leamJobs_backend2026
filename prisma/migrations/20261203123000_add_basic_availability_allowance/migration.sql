ALTER TABLE "SeekerProfile"
ADD COLUMN "availabilityIntroStartedAt" TIMESTAMP(3);

CREATE INDEX "SeekerProfile_availabilityIntroStartedAt_availability_idx"
ON "SeekerProfile"("availabilityIntroStartedAt", "availability");

UPDATE "SeekerProfile" AS profile
SET "availabilityIntroStartedAt" = CURRENT_TIMESTAMP
WHERE profile."availability" IN ('AVAILABLE_NOW', 'AVAILABLE_SOON')
  AND profile."availabilityIntroStartedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "Subscription" AS subscription
    JOIN "SubscriptionPlan" AS plan
      ON plan."id" = subscription."planId"
    WHERE subscription."userId" = profile."userId"
      AND subscription."status" = 'ACTIVE'::"SubscriptionStatus"
      AND subscription."startDate" IS NOT NULL
      AND subscription."startDate" <= CURRENT_TIMESTAMP
      AND subscription."endDate" IS NOT NULL
      AND subscription."endDate" > CURRENT_TIMESTAMP
      AND plan."key" IN ('PROFESSIONAL', 'PREMIUM')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "UserSubscriptionTrial" AS trial
    WHERE trial."userId" = profile."userId"
      AND trial."status" = 'ACTIVE'::"TrialStatus"
      AND trial."startAt" <= CURRENT_TIMESTAMP
      AND trial."endAt" > CURRENT_TIMESTAMP
      AND trial."grantedPlanKey" IN ('PROFESSIONAL', 'PREMIUM')
  );
