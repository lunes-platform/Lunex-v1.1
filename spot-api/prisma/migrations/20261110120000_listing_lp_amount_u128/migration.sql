-- markets-8: lpAmount mirrors the raw on-chain LP amount (u128 base units, up
-- to 39 integer digits). DECIMAL(36,18) only holds 18 integer digits, so the
-- activation of any listing whose LP reached 1e18 units failed with a numeric
-- overflow. Pure widening: the scale is unchanged, so existing values are
-- neither rounded nor rewritten.
-- (Hand-written; not generated with `prisma migrate diff`.)

-- AlterTable
ALTER TABLE "TokenListing" ALTER COLUMN "lpAmount" SET DATA TYPE DECIMAL(57,18);

-- AlterTable
ALTER TABLE "LiquidityLock" ALTER COLUMN "lpAmount" SET DATA TYPE DECIMAL(57,18);
