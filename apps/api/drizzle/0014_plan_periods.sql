-- Los planes pasan a venderse solo como pago único: 1 mes en ARS, o 1 año en ARS o USD.
-- El año arranca en 10 meses (2 gratis); se edita en /admin/precios. El USD mensual deja de venderse.
ALTER TABLE "plan_prices" ADD COLUMN "period" text DEFAULT 'month' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_prices" DROP CONSTRAINT "plan_prices_plan_currency_pk";--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_plan_period_currency_pk" PRIMARY KEY("plan","period","currency");--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_period_ck" CHECK ("plan_prices"."period" in ('month', 'year'));--> statement-breakpoint
INSERT INTO "plan_prices" ("plan", "period", "currency", "amount")
	SELECT "plan", 'year', "currency", "amount" * 10 FROM "plan_prices" WHERE "period" = 'month';--> statement-breakpoint
DELETE FROM "plan_prices" WHERE "period" = 'month' AND "currency" = 'USD';
