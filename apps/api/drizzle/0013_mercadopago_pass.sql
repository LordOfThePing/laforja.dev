-- Lemon Squeezy se da de baja: el cobro internacional pasa a ser un pase de 30 días pagado por
-- Checkout Pro de MercadoPago. 'lemonsqueezy' queda en el enum por las filas de test mode.
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'mercadopago_pass';
